//! `Users::PushSubscriptionsController` (reference/app/controllers/users/push_subscriptions_controller.rb):
//! the signed-in user's Web Push subscriptions.

pub mod test_notifications;

use std::collections::HashMap;
use std::sync::Mutex;

use campfire_db::{CachedStatements, Connection, PushSubscription};
use campfire_kit::{Ctx, Error, ParamMap, Result, StatusCode, format, permit_keys};
use campfire_views::users;
use ruby_compat::integer_cast;
use rusqlite::OptionalExtension;
use rusqlite::types::Value;

use crate::app::AppCtx;
use crate::concerns::{self, Before};
use crate::controllers::presenters;
use crate::controllers::presenters::page::framed_page;
use crate::integrations::net::{Network, guard};

pub async fn index(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    c.respond_to(&[&format::HTML])?;
    let user_id = concerns::require_current_user(c)?.id;
    let subscriptions = c.app().read(move |conn| PushSubscription::for_user(conn, user_id)).await?;
    let push_subscriptions: Vec<_> = subscriptions.iter().map(presenters::accounts::push_subscription).collect();
    framed_page!(c, StatusCode::OK, |ctx| users::PushSubscriptionsIndex { ctx, push_subscriptions: push_subscriptions.clone() }).await
}

pub async fn create(c: &mut Ctx) -> Result {
    c.wrap_parameters("push_subscription", None);
    concerns::before_actions(c, Before::default()).await?;
    let user_id = concerns::require_current_user(c)?.id;
    let params = push_subscription_params(c)?;

    // The bell checks the browser's current subscription once per page load. Never
    // silently re-enrol a device that the user removed from the server.
    if c.param_str("verify") == Some("1") {
        let registered = c.app().read(move |conn| registered_for_user(conn, user_id, &params)).await?;
        return c.json(StatusCode::OK, &serde_json::json!({ "registered": registered }));
    }

    let existing = {
        let params = params.clone();
        c.app().read(move |conn| find_by(conn, user_id, &params)).await?
    };
    match existing {
        // Existing endpoints must pass current validations
        Some(subscription) => {
            if validate(&subscription).await.is_empty() {
                let id = subscription.id;
                c.app().write(move |tx| presenters::accounts::touch(tx.conn(), "push_subscriptions", id, tx.now())).await?;
                Ok(c.head(StatusCode::OK))
            } else {
                Ok(c.head(StatusCode::UNPROCESSABLE_ENTITY))
            }
        }
        None => {
            let value = |key: &str| params.get(key).and_then(|p| p.to_s());
            let subscription = PushSubscription::new(
                user_id,
                value("endpoint").as_deref(),
                value("p256dh_key").as_deref(),
                value("auth_key").as_deref(),
                c.request.user_agent(),
            );
            let resolved = resolve_endpoint(&subscription).await;
            let result = c
                .app()
                .db
                .write(move |tx| PushSubscription::create(tx, &subscription, &|host| resolved.get(host).cloned().flatten()))
                .await;
            match result {
                Ok(_) => Ok(c.head(StatusCode::OK)),
                Err(campfire_db::Error::RecordInvalid(_)) => Ok(c.head(StatusCode::UNPROCESSABLE_ENTITY)),
                Err(error) => Err(Error::internal(error)),
            }
        }
    }
}

/// `@push_subscriptions.destroy_by(id: params[:id])`
pub async fn destroy(c: &mut Ctx) -> Result {
    concerns::before_actions(c, Before::default()).await?;
    let user_id = concerns::require_current_user(c)?.id;
    if let Some(id) = c.param_str("id").and_then(integer_cast) {
        c.app()
            .write(move |tx| match PushSubscription::find(tx.conn(), id) {
                Ok(subscription) if subscription.user_id == user_id => subscription.destroy(tx),
                Ok(_) | Err(campfire_db::Error::RecordNotFound(_)) => Ok(()),
                Err(error) => Err(error),
            })
            .await?;
    }
    let location = c.url_for(&campfire_routes::user_push_subscriptions());
    c.redirect_to(&location)
}

/// `params.require(:push_subscription).permit(:endpoint, :p256dh_key, :auth_key)`
fn push_subscription_params(c: &Ctx) -> Result<ParamMap> {
    Ok(c.params.require("push_subscription")?.permit(&permit_keys(&["endpoint", "p256dh_key", "auth_key"])))
}

fn registered_for_user(conn: &Connection, user_id: i64, params: &ParamMap) -> campfire_db::Result<bool> {
    let (Some(endpoint), Some(key), Some(auth)) = (params.str("endpoint"), params.str("p256dh_key"), params.str("auth_key")) else {
        return Ok(false);
    };
    Ok(PushSubscription::find_for_user_by_keys(conn, user_id, endpoint, key, auth)?.is_some())
}

/// `Current.user.push_subscriptions.find_by(push_subscription_params)`: only the given keys are
/// conditions (none at all finds the user's first subscription); nil is `IS NULL`.
fn find_by(conn: &Connection, user_id: i64, params: &ParamMap) -> campfire_db::Result<Option<PushSubscription>> {
    let mut sql = String::from(r#"SELECT "push_subscriptions"."id" FROM "push_subscriptions" WHERE "push_subscriptions"."user_id" = ?"#);
    let mut values = vec![Value::Integer(user_id)];
    for (key, param) in params.iter() {
        match param.to_s() {
            Some(value) => {
                sql.push_str(&format!(r#" AND "push_subscriptions"."{key}" = ?"#));
                values.push(Value::Text(value));
            }
            None => sql.push_str(&format!(r#" AND "push_subscriptions"."{key}" IS NULL"#)),
        }
    }
    sql.push_str(" LIMIT 1");
    let id: Option<i64> = conn.query_row_cached(&sql, rusqlite::params_from_iter(values), |row| row.get(0)).optional()?;
    id.map(|id| PushSubscription::find(conn, id)).transpose()
}

/// `subscription.valid?`
async fn validate(subscription: &PushSubscription) -> campfire_db::Errors {
    let resolved = resolve_endpoint(subscription).await;
    subscription.validate(&|host| resolved.get(host).cloned().flatten())
}

/// `RestrictedHTTP::PrivateNetworkGuard.resolve(endpoint_uri.host)`, done ahead of the (synchronous)
/// validation for the one host it asks about: a first pass records the host, then it's resolved.
async fn resolve_endpoint(subscription: &PushSubscription) -> HashMap<String, Option<String>> {
    let asked = Mutex::new(None);
    subscription.validate(&|host| {
        *asked.lock().unwrap() = Some(host.to_string());
        None
    });
    let mut resolved = HashMap::new();
    if let Some(host) = asked.into_inner().unwrap() {
        let network = Network::system();
        let ip = guard::resolve(&*network.resolver, &host).await.ok().map(|ip| ip.to_string());
        resolved.insert(host, ip);
    }
    resolved
}

#[cfg(test)]
mod tests {
    use super::*;
    use campfire_db::{Env, NewUser, User, run_write, schema};

    #[test]
    fn verify_matches_the_current_users_whole_subscription_without_registering_anything() {
        let env = Env::default();
        let mut conn = Connection::open_in_memory().unwrap();
        schema::prepare(&mut conn, "test", &*env.clock).unwrap();
        let endpoint = "https://fcm.googleapis.com/fcm/send/example";
        let mut params = ParamMap::new();
        params.insert("endpoint", endpoint.into());
        params.insert("p256dh_key", "public".into());
        params.insert("auth_key", "auth".into());
        assert!(!registered_for_user(&conn, 1, &params).unwrap());
        assert_eq!(PushSubscription::count(&conn).unwrap(), 0);

        let saved = run_write(&conn, &env, |tx| {
            let user = User::create(tx, NewUser { name: "Alice".into(), ..Default::default() })?;
            let device = PushSubscription::new(user.id, Some(endpoint), Some("public"), Some("auth"), None);
            PushSubscription::create(tx, &device, &|_| Some("142.250.185.206".into()))
        })
        .unwrap();
        conn.pragma_update(None, "query_only", true).unwrap();
        assert!(registered_for_user(&conn, saved.user_id, &params).unwrap());
        assert!(!registered_for_user(&conn, saved.user_id + 1, &params).unwrap());
        params.insert("auth_key", "changed".into());
        assert!(!registered_for_user(&conn, saved.user_id, &params).unwrap());
        assert!(!registered_for_user(&conn, saved.user_id, &ParamMap::new()).unwrap());
    }
}

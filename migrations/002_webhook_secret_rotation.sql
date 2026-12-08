-- Secret rotation: for a grace period after a rotation, deliveries are
-- signed with both the new and the previous secret.
alter table webhook_subscriptions
  add column previous_secret text,
  add column previous_secret_expires_at timestamptz;

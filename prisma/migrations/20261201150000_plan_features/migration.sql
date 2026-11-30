-- Calls and chat features become plan features. Nothing changes for members: the new Free plan
-- includes all of them, and existing paid plans get them too, so an administrator who later moves a
-- feature off the Free plan keeps it for subscribers.

INSERT INTO "tbl_subscription_plan" ("plan_key", "name", "description", "tier", "entitlements", "display_order", "is_activated")
VALUES (
  'free',
  'Free',
  'What every member gets without a subscription.',
  0,
  '{"seeWhoLiked": false, "rewind": false, "advancedFilters": false, "incognito": false, "voiceCalls": true, "videoCalls": true, "chatPhotos": true, "voiceMessages": true, "gifs": true, "reactions": true, "replies": true, "readReceipts": true}'::jsonb,
  -1,
  true
)
ON CONFLICT ("plan_key") DO NOTHING;

UPDATE "tbl_subscription_plan"
SET "entitlements" = '{"voiceCalls": true, "videoCalls": true, "chatPhotos": true, "voiceMessages": true, "gifs": true, "reactions": true, "replies": true, "readReceipts": true}'::jsonb || "entitlements"
WHERE "plan_key" <> 'free';

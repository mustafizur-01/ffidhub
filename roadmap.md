## Hourly AI custom status
- [ ] Create the secure hourly Lovable Cloud Job; this workspace has no supported job-creation control. Then add protected status storage, bounded AI generation, admin pause/resume, and the Home display; deploy and verify.

## Message notifications
- [x] Only listen for new-message alerts while online and subscribed; stop listening when offline and reconnect when online.

## Ad-supported daily bonus
- [x] Set the ₹2 wallet bonus to a 48-hour minimum interval in the server claim rule and countdown. Do not require ad views for withdrawable credit.
- [x] Show a first-screen notice while AdSense setup is incomplete; hide it once all placements are configured.
- [ ] Add the publisher ID and four unit IDs to home-top, home-bottom, tournaments-top, and games-bottom; verify real ads are serving before announcing income. Waiting on the user’s IDs.

## Selected security findings
- [x] Block unbacked withdrawal refunds, self-purchases/offers, forged bids, free listing boosts, and forged VIP benefits.
- [x] Require authenticated price estimates; keep tournament room credentials private and validate joins and refunds server-side.
- [x] Limit direct APK file access to admins and serve published downloads with short-lived signed links.

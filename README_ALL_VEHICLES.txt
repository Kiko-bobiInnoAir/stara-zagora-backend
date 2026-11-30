STARA ZAGORA BACKEND — ALL VEHICLES FIX

Included:
- server.js: updated from the user's uploaded server.js.
- README_ALL_VEHICLES.txt: deployment notes.

Behavior changes:
1. /vehicles now returns every vehicle received from the upstream WebSocket:
   city buses, trolleybuses, and BDZ trains.
2. BDZ detection is diagnostic only; it is not used to exclude trains.
3. Empty WebSocket frames do not erase the last known vehicle cache.
4. /vehicles/diagnostic reports all cached vehicles, separates city and BDZ
   counts for visibility, and keeps a rolling history of the last 10 frames.
5. Existing API URL, WebSocket URL, request queue, arrivals, stops, and
   live-tracking logic are retained.

Validation:
- Node.js syntax check passed (node --check).

Deployment:
- Replace the repository's server.js with this server.js.
- Commit and wait for Render deployment.
- Check /vehicles and /vehicles/diagnostic.

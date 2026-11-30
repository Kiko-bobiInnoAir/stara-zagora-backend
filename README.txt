STARA ZAGORA BACKEND — CITY VEHICLES ONLY PATCH

This version keeps the existing upstream API and WebSocket URLs, queue,
arrivals logic, and route/trip logic.

Changes:
1. Filters BDZ train tuples using the confirmed marker: raw[3] contains "bdz".
   City vehicle tuples (for example raw[3] = "36-11") are retained.
2. Makes WebSocket row extraction traverse the actual parsed message tree,
   rather than relying on one fixed wrapper property.
3. Adds GET /vehicles/diagnostic with WebSocket state, last frame shape,
   parsed/city/BDZ counts, and sample retained city records.
4. Corrects GPS tuple coordinates to raw[8], matching the observed feed rows.
5. GET /vehicles returns only rows without the BDZ marker.

Deploy:
- Replace the repository's server.js with this server.js.
- Commit/push and wait for Render deployment to finish.
- Check /vehicles/diagnostic first.
- Then check /vehicles. It should contain city transport vehicles only.

Do not replace API/WS URLs or change environment variables for this patch.

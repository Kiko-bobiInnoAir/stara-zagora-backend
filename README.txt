STARA ZAGORA BACKEND - PATCH

Included:
- server.js: patched backend
- package.json: minimal runtime dependencies

What changed:
1. Deduplicates route-specific stop rows by boardId so one physical stop is polled once.
2. Keeps the original positional-array stop format expected by the Android app.
3. Merges line-key lists from duplicate rows into the retained stop row.
4. Accepts both array and object response formats from /virtual-board.
5. Normalizes positional arrival tuples internally for LiveTracking while /arrivals still returns raw arrivals.
6. Logs upstream row count and unique physical-stop count at startup.
7. Removes the verbose full-trip JSON dump from the live endpoint.

Important:
- The patch does not modify the Livetransport upstream server.
- routes.json remains optional, as in the current backend.
- The exact number of unique boardIds is determined at runtime and printed in Render logs.
- Railway objects are NOT deleted based on their names. The backend deduplicates by boardId only; a reliable railway-vs-bus classification needs an authoritative field from the upstream payload.

Deploy:
1. Back up the current GitHub repository.
2. Replace the repository server.js with this server.js.
3. Keep any existing routes.json and other data files.
4. Commit and push to main; Render should auto-deploy.
5. Check logs for: "Upstream rows: ...; unique physical stops by boardId: ...".
6. Test /stops, /arrivals/<boardId>, /vehicles and /liveTracking.

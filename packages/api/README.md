
## Access levels

Shared contract: piecosystem `docs/access-levels.md`. Five levels: view, content-creation, operate, setup, admin.

- `PIMATRIX_KEY_<LEVEL>` holds one key per level. `PIMATRIX_ACCESS_ENFORCE`: `off` (default, unchanged), `log`, `on`.
- In `on` mode the LAN operator whitelist still bypasses the check (rollout step 7 removes it), and the legacy `PIMATRIX_API_KEY` steps aside for the level keys.
- Routing, mute, RTSP, multiview, capture start and stop, crop and effects, composites and quick-option apply are operate. Quick-option create and update, and composite definitions, are content-creation. Capture settings and quick-option deletes are setup.
- `/health`, `/ready` and `POST /api/v1/auth/verify` stay open.

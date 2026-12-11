---
name: Clan fixture line-ups (coach 7-player selection)
description: How clan-vs-clan fixtures get their player-vs-player line-ups — coach picks per match (max 7), the admin pairs only those players.
---

## Rule

A clan-vs-clan fixture's player-vs-player line-up is chosen **per match** by the clan's
President/Coach (`match_team_rosters` rows), capped at **7 players** (`DEFAULT_MATCH_LINEUP_LIMIT`
in `artifacts/api-server/src/routes/teams.ts`; a tournament's `players_per_team` may lower the
cap but never raise it). The admin's pairing screen (`GET /admin/matches/:id/lineups`) returns
ONLY those per-match selections — there is deliberately NO fallback to the registered
tournament roster or the whole squad, so the admin can only pair players the two coaches
picked. `POST /admin/matches/:id/player-games` enforces the same order server-side:
per-match line-up → registered tournament roster → plain clan member (legacy fixtures only).

**Why:** coaches pick who plays each fixture from the "Select Players" button on the fixture
card (`artifacts/wg-platform/src/pages/fixtures.tsx`, `MatchLineupPickerDialog`); the admin
pairs those selections by hand in the admin match dialog. Any fallback would let an admin
pair a player a coach never selected for that match.

## How to apply

- Keep the 7-cap in `resolveLineupContext` (teams.ts) and the `playerIds.length > limit` check in the PUT route.
- Keep `loadSide` in `/admin/matches/:id/lineups` strictly on `match_team_rosters`; do not re-add squad fallbacks.
- The fixtures page button visibility comes from `GET /teams/led-by-me` (clans the session player is President/Coach of) — registered BEFORE the `/teams/:id` routes in teams.ts so `:id` does not swallow it.

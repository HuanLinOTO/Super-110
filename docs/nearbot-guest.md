# NearBot Guest runtime

Run one independent Super-110/DSH profile per user's KVM Guest. A single process owns its local data disk and SQLite database. Never mount this profile on the product control plane or reuse a personal DSH profile. The profile operator, not a Bot, controls configuration and all provider registration.

## Composition

- Enable `externalRuntime: true` on the `@super110/core` row. Apply its matching core patch, or mount its `super110-nearbot-worker` preset (with `plugins: []`) explicitly. Keep the normal router preset. Use the locked DSH 0.2.2-rc.1 family with the corresponding session persistence, query, and in-process spawn services. Preserve all unrelated fields when supplying a Cordis config override.
- Set an absolute private `stateDir` and `workerWorkspace` in the Guest. Persist both and the DSH profile data on the Guest data disk. The Worker directory is `<workerWorkspace>/bots/<botId>`. An independent Bot has independent task sessions, a Bot-bound persona, and a distinct working directory. This is not an OS security boundary against another process on the same UID; do not give any model terminal, generic filesystem, program execution, or user-supplied plugin access.
- Use the authenticated NearBot outbound Source only: kind `nearbot`, instance exactly the provisioned Guest UUID, channel `private`, channel ID the product Session UUID. Do not expose the DSH web gateway, Super-110 Panel, CDP, or desktop port. Do not mount other adapters or let the control plane execute a Worker. Guest/auth/model credentials must not be placed in job prompts or exported tool outputs.

## Typed runtime contract

Only the trusted in-process Source calls `ctx.super110.external`. A successful authenticated poll renews a short lease; explicit denial or transport failure clears it. The lease is not stored. It is checked at command acceptance, Worker admission, model-step boundaries, and tool dispatch. A committed command is an acceptance receipt, not proof of execution. SQLite commits the idempotency key together with the initial ticket or queued operation. Replay the same operation under its original key; a different intent under that key is rejected.

The product Session maps to one Super-110 ticket; the reserved DSH Worker session is separate. Finishing a Worker turn leaves the product ticket available for follow-ups; explicit stop closes it. Uncertain in-flight work is marked failed on restart and is not rerun automatically. This protects against repeating an effect but does not establish exactly-once completion of DSH or an external system. Only the bounded final public text is projected by the external ticket API, never raw DSH reasoning or tool structures.

Schedule rules use the DSH Cron engine, one Guest clock and explicit timezones. After downtime, only the latest elapsed occurrence is considered. The receipt, ticket creation or follow-up enqueue, and next deadline commit together. Use `occurrencesAfter` for replay; a configured target that is unavailable will not silently create a new ticket.

## Optional, restricted capabilities

Both `guestBrowser` and `guestDesktop` are absent by default. Enable them only after validating the actual non-root Ubuntu Guest and configuring default-deny network policy. Do not opt in by changing the Worker tools or using a generic browser/computer-use provider.

- Browser: configure `sites` as a map of short resource aliases to fixed approved HTTPS documents; optionally configure a trusted absolute Chromium `executablePath`. Install supported Playwright Chromium in the Guest before enabling. The isolated browser only renders bounded HTML or text, with no external subresources, scripts, file uploads/downloads, or shared cookies. The model cannot supply a network destination. The Guest network policy remains responsible for restricting the broker to the approved upstreams and excluding control-plane/private destinations.
- Desktop: configure the dedicated local X11 `display`, absolute private `xAuthorityPath`, and approved `apps` mapping names to `wmClass` and allowed `actions` (only `status` or `activate`). The provider accepts only a dedicated non-root local session with supported window manager. An advisory model request does not execute anything. Only the matching, authenticated user approval runs the one fixed action; approvals expire in 45 seconds, are consumed once, and do not survive runtime restart. This is not arbitrary computer control; Wayland, screenshots, typing, and pointer input are not supplied here.

Verification: normal `pnpm check` and `pnpm run build` run the core tests. To opt into real isolated Chromium with a local test fixture, set `SUPER110_TEST_CHROMIUM` to an absolute supported executable and run `pnpm exec vitest run packages/core/tests/guest-local-providers.spec.ts`. A host-side Chromium fixture is not verification of Linux isolation, a real paid account, or a target Linux desktop. Before enabling capabilities, verify two independent Guests and the approved actions against a purpose-built X11 session, not an interactive personal desktop.

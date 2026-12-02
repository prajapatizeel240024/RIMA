# Decisions

The request: let staff extend a rental past the week a rental normally lasts, and keep a record of who extended it and when.

## What changed

- A new table, `rental_extensions`, with one row per extension: the rental, who extended it, when, the due date before and after, and an optional reason. Added by migration `0001_rental_extensions`.
- A new action, extend, on the Rental screen and as `POST /v1/rentals/:id/extend` in the API. It moves the rental's `due_at` and writes one extension row, in one transaction.
- The Rental screen shows the extensions under the rental's details, and the Shop screen marks extended rentals in the Due column.
- The edit rule now accepts a rental's current due date even when it is more than 7 days after check-out. See "The kiosks" below.
- `docs/api.md` documents the new endpoint, the new `extensions` field on the rental object, and the edit rule.

## The due date stays on the rental

`rentals.due_at` is still the one current due date. Late fees, the overdue status, the Shop list and the kiosks all read it and none of them changed. The extensions table is the history, not a second source of truth. The alternative, deriving the due date from the latest extension, would have touched every reader for no gain.

## An extension is its own action, not part of the edit form

The edit form replaces the due date, PO number and note together, and the kiosk sends the whole form back on every save. If extending were "edit with a later date", every saved form would have to be inspected to decide whether it was an extension, and a kiosk resending an unchanged form would be hard to tell from a deliberate one. A separate action with its own endpoint makes the audit record exact: a row is written only when someone extended.

## Rules for extending

- Only while the rental is out, at the staff member's own shop. Same as check-in and edit.
- The new due date must be later than the current one, on a day the shop is open.
- One extension adds at most 7 days, counted from the current due date or from today, whichever is later. A rental can be extended again, so there is no cap on the total. The cap keeps a typo from parking a tool for a year while matching how the shops already think in weeks. It is the constant `MAX_EXTENSION_DAYS`. Counting from today matters: the first version counted from the due date only, and testing against the seed data showed that a rental two weeks overdue could not be extended at all.
- An overdue rental can be extended. That is the usual case: the customer calls after the tool was due. Extending it moves the due date forward, so the late days before the extension are not charged. That is a business choice the operations manager should confirm; if the shops want to charge for those days, the fee would need to be settled at the time of the extension instead.

## The kiosks

The kiosk app changes a few times a year, so the API it uses had to keep working unchanged.

- `PUT /v1/rentals/:id` still takes the same three fields. The only change is that a due date equal to the rental's current due date is accepted even when it is past the 7-day limit. Without this, a kiosk saving the edit form of an extended rental would be refused, because the form carries the extended date. The kiosk still cannot push a due date past the week on its own; the error message points at extending.
- The kiosk resends a request that gets no answer within 5 seconds, and the traffic sample shows those repeats. The extend endpoint is safe to repeat: when the rental is already due on the requested day it returns 200 and writes nothing, so a repeat does not record a second extension. The rental row is locked for the duration of the transaction so two concurrent requests cannot both apply.
- The `extensions` array was added to the rental object everywhere, including the list, so the object has one shape. It is empty for most rentals and costs one extra query per page only when a page has extended rentals.

## Considered and not done

- A general change log for rentals (edits, check-ins, extensions in one table). It would be more useful to a shop manager, but the request was specific and the time box was short. The extensions table can be folded into such a log later.
- A configurable rules layer, with the limits in a config file. The shops share one policy, the limits are two constants, and a policy that varied per shop would belong in a column on `shops`, not in a file.
- Showing extensions on the customer's rental history. Left out to keep the change focused; the Rental screen has them.

## How it was verified

- `npm run typecheck`, `npm test` (the fee tests and the new `test/extensions.test.ts`) and `npm run build` pass.
- Docker was not available on the machine where this was written, so the migration and the app were run against a throwaway Homebrew PostgreSQL 16 on the same port and credentials. `npm run setup` applied both migrations and loaded the seed.
- Through the API: extend, the kiosk-style repeat of the same request (200, one row), Sunday, more than a week, moving back, wrong shop, no staff header, bad body, extending a returned rental, extending an overdue rental and checking it in with no fee, and the kiosk `PUT` sending the whole form back with the extended date (accepted) and with a later date (refused, with the message pointing at extend).
- In the browser: the Shop list marks the extended rental, the Rental page shows the history, the Extend form rejects a Sunday with the message inline and records an extension with a reason, and saving the Edit form unchanged afterwards keeps the extended due date.

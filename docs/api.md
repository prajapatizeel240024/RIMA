# Rental Desk API

Rental Desk serves this API under `/v1`. The kiosks at the counters and accounting's nightly job use it.

A sample of real traffic is in [`traffic-sample.jsonl`](traffic-sample.jsonl): one request per line, with the time it was made and the response.

## Conventions

- Request and response bodies are JSON, except the late fee export, which is CSV.
- Timestamps are local shop time, formatted `YYYY-MM-DDTHH:mm:ss`. Dates are `YYYY-MM-DD`.
- Money is an integer number of cents, except in the late fee export.
- Reads need no authentication. Writes (`POST`, `PUT`) need an `X-Staff-Id` header holding the id of the staff member making the change. Without a valid one the API returns 401.

## Errors

```json
{ "error": { "code": "invalid_due_date", "message": "The shops are closed on Sunday. Choose another due date." } }
```

| Status | Codes | When |
| --- | --- | --- |
| 400 | `invalid_request` | The body is not a JSON object, a field is missing or has the wrong type, or a query parameter is not valid. |
| 401 | `unauthorized` | A write without a valid `X-Staff-Id`. |
| 404 | `not_found` | No such rental or endpoint. |
| 409 | `already_returned` | Checking in or editing a rental that is already back. |
| 422 | `invalid_due_date`, `wrong_shop`, `unknown_customer`, `unknown_tool` | The request is well formed but breaks a rule. |

## Rules

- A rental is due at the shop's closing time on its due date.
- A due date must be a day the shop is open, so never a Sunday.
- A rental lasts 1 to 7 days: the due date is at least 1 and at most 7 days after the check-out date.
- A rental that is still out can be extended past that: each extension moves the due date later, to at most 7 days after the current due date or after today, whichever is later. A rental can be extended more than once. Each extension is recorded with the staff member who made it and when.
- Staff can only check out, check in, edit or extend rentals at their own shop.
- A tool checked in after it is due is charged its daily rate for each calendar day after the due date.

## The rental object

```json
{
  "id": 9131,
  "shop_id": 1,
  "customer_id": 1068,
  "tool_id": 36,
  "checked_out_at": "2026-11-27T07:48:12",
  "checked_out_by": 3,
  "due_at": "2026-12-01T18:00:00",
  "checked_in_at": null,
  "checked_in_by": null,
  "late_fee_cents": null,
  "po_number": "PO-48213",
  "note": null,
  "status": "out",
  "extensions": [
    {
      "id": 12,
      "extended_at": "2026-11-30T09:12:40",
      "extended_by": 3,
      "previous_due_at": "2026-12-01T18:00:00",
      "new_due_at": "2026-12-04T18:00:00",
      "reason": "Customer called, job running long."
    }
  ]
}
```

`status` is `out` (not back, not yet due), `overdue` (not back, past `due_at`) or `returned`. `checked_in_at`, `checked_in_by` and `late_fee_cents` are null until the rental is returned. `po_number` and `note` are null when empty.

`extensions` lists the times the due date was extended, oldest first, and is empty for most rentals. `due_at` is always the current due date.

## Endpoints

### GET /v1/shops

`{ "shops": [{ "id": 1, "name": "Downtown", "opens_at": "07:00", "closes_at": "18:00" }] }`

### GET /v1/tools

`{ "tools": [{ "id": 36, "name": "Plate Compactor", "category": "Compaction & Earthmoving", "daily_rate_cents": 6200 }] }`, ordered by category and name.

### GET /v1/customers?q=

Customers whose name contains `q` (required, case-insensitive), ordered by name, at most 50.

`{ "customers": [{ "id": 1068, "name": "Hendricks Construction", "kind": "contractor", "phone": "(402) 555-4859", "email": "jobs@hendricksconstruction.example" }] }`

### GET /v1/rentals?shop_id=&status=&page=

Rentals ordered by `due_at`, then `id`, 50 per page. All parameters are optional: `shop_id` limits the list to one shop, `status` is `out`, `overdue` or `returned`, `page` starts at 1.

`{ "rentals": [ ... ], "page": 1, "total": 31 }`, where `total` counts all matching rentals.

### GET /v1/rentals/:id

One rental, or 404.

### POST /v1/rentals

Checks a tool out. The rental is recorded as checked out now, by the staff member in `X-Staff-Id`.

```json
{ "shop_id": 1, "customer_id": 1068, "tool_id": 36, "due_date": "2026-12-01", "po_number": "PO-48213", "note": null }
```

`po_number` and `note` are optional. Returns 201 with the rental.

### PUT /v1/rentals/:id

Replaces the editable fields of a rental that is still out.

```json
{ "due_date": "2026-12-02", "po_number": "PO-48213", "note": "Fuel can loaned." }
```

All three fields are required and all three are replaced; send null to clear `po_number` or `note`. The due date rules apply to `due_date`: it must be 1 to 7 days after the check-out date, or the rental's current due date, so that sending back the form of an extended rental keeps its due date. Once a rental has been extended, its due date can only be kept by this endpoint, not moved: 422 `invalid_due_date` otherwise, so the extension history and the due date cannot disagree. To move a due date further out, extend the rental. Returns 200 with the rental, or 409 `already_returned`.

### POST /v1/rentals/:id/extend

Extends a rental that is still out: moves its due date to `due_date` and records the extension as made now, by the staff member in `X-Staff-Id`.

```json
{ "due_date": "2026-12-04", "reason": "Customer called, job running long." }
```

`reason` is optional. `due_date` must be after the current due date, on a day the shop is open, and at most 7 days after the current due date or after today, whichever is later. An overdue rental can be extended. Returns 200 with the rental, including the new entry in `extensions`, or 409 `already_returned`.

A request whose `due_date` is the day the rental is already due on returns 200 and records nothing, so sending the same request again is safe.

### POST /v1/rentals/:id/check-in

Checks the rental in now, by the staff member in `X-Staff-Id`. No body. Returns 200 with the rental, including its `late_fee_cents`, or 409 `already_returned`.

### GET /v1/export/late-fees?month=YYYY-MM

CSV for accounting: one row per rental checked in during the month with a late fee, ordered by check-in time, then a `TOTAL` row. The late fee is in dollars with two decimals.

```
rental_id,shop,customer,checked_in_at,late_fee
9120,Downtown,Hendricks Construction,2026-11-03T08:15:22,62.00
9164,Riverbend,Mara Lindqvist,2026-11-05T16:40:03,96.00
TOTAL,,,,158.00
```

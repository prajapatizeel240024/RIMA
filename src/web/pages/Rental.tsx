import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import type { RentalExtensionView, RentalPage, RentalView } from "../../server/app";
import { Problem, Title, useStaff } from "../Layout";
import { day, dayAndTime, money, plural } from "../format";
import { type RequestError, request } from "../request";

export function Rental() {
  const staff = useStaff();
  const { id } = useParams();
  const location = useLocation();
  const queryClient = useQueryClient();
  const queryKey = ["rental", id];
  const loaded = useQuery<RentalPage, RequestError>({ queryKey, queryFn: () => request(`/rentals/${id}`) });
  const change = useMutation<RentalPage, RequestError, { method: string; path: string; body?: unknown }>({
    mutationFn: ({ method, path, body }) => request(`/rentals/${id}${path}`, { method, body }),
    onSuccess: (data) => queryClient.setQueryData(queryKey, data),
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });
  if (loaded.error) return <Problem error={loaded.error} />;
  if (!loaded.data) return null;
  const { rental, extensions } = loaded.data;
  const problem = change.error?.message ?? (change.isIdle ? location.state?.problem : undefined);
  const canChange = rental.status !== "returned" && rental.shopId === staff.shopId;
  return (
    <>
      <Title>{rental.toolName}</Title>
      <h1>{rental.toolName}</h1>
      {problem && <p className="notice late">{problem}</p>}
      <Notice rental={rental} />
      {canChange && (
        <p>
          <button onClick={() => change.mutate({ method: "POST", path: "/check-in" })}>Check in</button>
        </p>
      )}
      <dl>
        <dt>Customer</dt>
        <dd>
          <Link to={`/customers/${rental.customerId}`}>{rental.customerName}</Link>
        </dd>
        <dt>Shop</dt>
        <dd>{rental.shopName}</dd>
        <dt>Daily rate</dt>
        <dd>{money(rental.dailyRateCents)}</dd>
        <dt>Checked out</dt>
        <dd>
          {dayAndTime(rental.checkedOutAt)} by {rental.checkedOutByName}
        </dd>
        <dt>Due</dt>
        <dd>
          {dayAndTime(rental.dueAt)}
          {rental.extensionCount > 0 && (
            <span className="muted"> · extended {plural(rental.extensionCount, "time")}</span>
          )}
        </dd>
        <dt>PO number</dt>
        <dd>{rental.poNumber ?? "None"}</dd>
        <dt>Note</dt>
        <dd>{rental.note ?? "None"}</dd>
        {rental.checkedInAt && (
          <>
            <dt>Checked in</dt>
            <dd>
              {dayAndTime(rental.checkedInAt)} by {rental.checkedInByName}
            </dd>
            <dt>Late fee</dt>
            <dd>{money(rental.lateFeeCents ?? 0)}</dd>
          </>
        )}
      </dl>
      {extensions.length > 0 && <Extensions extensions={extensions} />}
      {canChange && (
        <ExtendForm
          key={rental.dueAt}
          page={loaded.data}
          onExtend={(body) => change.mutate({ method: "POST", path: "/extend", body })}
        />
      )}
      {canChange && (
        <EditForm
          key={`${rental.dueAt} ${rental.poNumber} ${rental.note}`}
          rental={rental}
          extended={extensions.length > 0}
          onSave={(body) => change.mutate({ method: "PUT", path: "", body })}
        />
      )}
      <p>
        <Link to="/shop">Back to {staff.shopName}</Link>
      </p>
    </>
  );
}

function Notice({ rental }: { rental: RentalView }) {
  if (rental.status === "out") return <p className="notice">Out.</p>;
  if (rental.status === "overdue") return <p className="notice late">Out and overdue.</p>;
  if (!rental.lateFeeCents) return <p className="notice">Checked in. No late fee.</p>;
  return (
    <p className="notice late">
      Checked in {plural(rental.daysLate, "day")} late. Late fee: <strong>{money(rental.lateFeeCents)}</strong> (
      {plural(rental.daysLate, "day")} at {money(rental.dailyRateCents)} a day).
    </p>
  );
}

function Extensions({ extensions }: { extensions: RentalExtensionView[] }) {
  return (
    <>
      <h2>Extensions</h2>
      <ul>
        {extensions.map((extension) => (
          <li key={extension.id}>
            Due date moved from {day(extension.previousDueAt)} to {day(extension.newDueAt)} by {extension.extendedByName}{" "}
            on {dayAndTime(extension.extendedAt)}.{extension.reason && <span className="muted"> {extension.reason}</span>}
          </li>
        ))}
      </ul>
    </>
  );
}

type Extend = { dueDate: string; reason: string };

function ExtendForm({ page, onExtend }: { page: RentalPage; onExtend: (extend: Extend) => void }) {
  const [extend, setExtend] = useState<Extend>({ dueDate: page.defaultExtensionDate, reason: "" });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onExtend(extend);
  };
  return (
    <>
      <h2>Extend</h2>
      <p className="muted">
        Keep the tool out past {day(page.rental.dueAt)}. An extension adds up to a week; extend again if the customer
        needs longer.
      </p>
      <form className="stacked" onSubmit={submit}>
        <label>
          New due date
          <input
            type="date"
            required
            min={page.firstExtensionDate}
            max={page.lastExtensionDate}
            value={extend.dueDate}
            onChange={(event) => setExtend({ ...extend, dueDate: event.target.value })}
          />
        </label>
        <label>
          Reason (optional)
          <input
            type="text"
            value={extend.reason}
            onChange={(event) => setExtend({ ...extend, reason: event.target.value })}
          />
        </label>
        <button>Extend</button>
      </form>
    </>
  );
}

type Edit = { dueDate: string; poNumber: string; note: string };

// Once a rental has been extended its due date changes only by extending again, so the field is read-only here.
function EditForm({ rental, extended, onSave }: { rental: RentalView; extended: boolean; onSave: (edit: Edit) => void }) {
  const [edit, setEdit] = useState<Edit>({
    dueDate: rental.dueAt.slice(0, 10),
    poNumber: rental.poNumber ?? "",
    note: rental.note ?? "",
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave(edit);
  };
  return (
    <>
      <h2>Edit</h2>
      <form className="stacked" onSubmit={submit}>
        <label>
          Due date
          <input
            type="date"
            required
            readOnly={extended}
            title={extended ? "This rental has been extended, so its due date now changes only by extending it again." : undefined}
            value={edit.dueDate}
            onChange={(event) => setEdit({ ...edit, dueDate: event.target.value })}
          />
          {extended && <small>Extended: the due date changes only by extending again.</small>}
        </label>
        <label>
          PO number
          <input
            type="text"
            value={edit.poNumber}
            onChange={(event) => setEdit({ ...edit, poNumber: event.target.value })}
          />
        </label>
        <label>
          Note
          <textarea rows={3} value={edit.note} onChange={(event) => setEdit({ ...edit, note: event.target.value })} />
        </label>
        <button>Save</button>
      </form>
    </>
  );
}

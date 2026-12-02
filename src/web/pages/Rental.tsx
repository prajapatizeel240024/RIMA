import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link, useLocation, useParams } from "react-router";
import type { RentalView } from "../../server/app";
import { Problem, Title, useStaff } from "../Layout";
import { dayAndTime, money, plural } from "../format";
import { type RequestError, request } from "../request";

type Loaded = { rental: RentalView };

export function Rental() {
  const staff = useStaff();
  const { id } = useParams();
  const location = useLocation();
  const queryClient = useQueryClient();
  const queryKey = ["rental", id];
  const loaded = useQuery<Loaded, RequestError>({ queryKey, queryFn: () => request(`/rentals/${id}`) });
  const change = useMutation<Loaded, RequestError, { method: string; path: string; body?: unknown }>({
    mutationFn: ({ method, path, body }) => request(`/rentals/${id}${path}`, { method, body }),
    onSuccess: (data) => queryClient.setQueryData(queryKey, data),
    onError: () => queryClient.invalidateQueries({ queryKey }),
  });
  if (loaded.error) return <Problem error={loaded.error} />;
  if (!loaded.data) return null;
  const { rental } = loaded.data;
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
        <dd>{dayAndTime(rental.dueAt)}</dd>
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
      {canChange && (
        <EditForm
          key={`${rental.dueAt} ${rental.poNumber} ${rental.note}`}
          rental={rental}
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

type Edit = { dueDate: string; poNumber: string; note: string };

function EditForm({ rental, onSave }: { rental: RentalView; onSave: (edit: Edit) => void }) {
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
            value={edit.dueDate}
            onChange={(event) => setEdit({ ...edit, dueDate: event.target.value })}
          />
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

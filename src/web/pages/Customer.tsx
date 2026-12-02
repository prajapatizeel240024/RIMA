import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import type { CustomerRentalView } from "../../server/app";
import type { Customer as CustomerRecord } from "../../server/customers";
import { Problem, Title } from "../Layout";
import { day, dayAndTime, money, plural } from "../format";
import { type RequestError, request } from "../request";

export function Customer() {
  const { id } = useParams();
  const loaded = useQuery<{ customer: CustomerRecord; rentals: CustomerRentalView[] }, RequestError>({
    queryKey: ["customer", id],
    queryFn: () => request(`/customers/${id}`),
  });
  if (loaded.error) return <Problem error={loaded.error} />;
  if (!loaded.data) return null;
  const { customer, rentals } = loaded.data;
  const out = rentals.filter((rental) => !rental.checkedInAt).length;
  const fees = rentals.reduce((total, rental) => total + (rental.lateFeeCents ?? 0), 0);
  const late = rentals.filter((rental) => rental.lateFeeCents).length;
  return (
    <>
      <Title>{customer.name}</Title>
      <h1>{customer.name}</h1>
      <p className="muted">{[customer.kind, customer.phone, customer.email].filter(Boolean).join(" · ")}</p>
      <p>
        {plural(rentals.length, "rental")}, {out} out now. Late fees: {money(fees)} on {plural(late, "rental")}.{" "}
        <Link className="button" to={`/check-out?customer=${customer.id}`}>
          Check out a tool
        </Link>
      </p>
      <table>
        <thead>
          <tr>
            <th>Checked out</th>
            <th>Shop</th>
            <th>Tool</th>
            <th>Due</th>
            <th>Checked in</th>
            <th className="amount">Late fee</th>
          </tr>
        </thead>
        <tbody>
          {rentals.map((rental) => (
            <tr key={rental.id}>
              <td>{dayAndTime(rental.checkedOutAt)}</td>
              <td>{rental.shopName}</td>
              <td>
                <Link to={`/rentals/${rental.id}`}>{rental.toolName}</Link>
              </td>
              <td>{day(rental.dueAt)}</td>
              <td>{rental.checkedInAt ? dayAndTime(rental.checkedInAt) : "Out"}</td>
              <td className="amount">{rental.lateFeeCents ? money(rental.lateFeeCents) : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

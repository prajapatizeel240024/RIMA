import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router";
import type { RentalView } from "../../server/app";
import { Problem, Title, useStaff } from "../Layout";
import { day, dayAndTime, plural } from "../format";
import { type RequestError, request } from "../request";

export function Shop() {
  const staff = useStaff();
  const navigate = useNavigate();
  const shop = useQuery<{ rentals: RentalView[] }, RequestError>({
    queryKey: ["shop", staff.shopId],
    queryFn: () => request("/shop"),
  });
  const checkIn = useMutation<unknown, RequestError, number>({
    mutationFn: (rentalId) => request(`/rentals/${rentalId}/check-in`, { method: "POST" }),
    onSettled: (_data, error, rentalId) => navigate(`/rentals/${rentalId}`, { state: { problem: error?.message } }),
  });
  if (shop.error) return <Problem error={shop.error} />;
  if (!shop.data) return null;
  const { rentals } = shop.data;
  const overdue = rentals.filter((rental) => rental.status === "overdue").length;
  return (
    <>
      <Title>{staff.shopName}</Title>
      <h1>{staff.shopName}</h1>
      <p>
        {plural(rentals.length, "tool")} out, {overdue} overdue.{" "}
        <Link className="button" to="/customers">
          Check out a tool
        </Link>
      </p>
      <table>
        <thead>
          <tr>
            <th>Tool</th>
            <th>Customer</th>
            <th>Checked out</th>
            <th>Due</th>
            <th></th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {rentals.map((rental) => (
            <tr key={rental.id} className={rental.status === "overdue" ? "overdue" : undefined}>
              <td>
                <Link to={`/rentals/${rental.id}`}>{rental.toolName}</Link>
              </td>
              <td>
                <Link to={`/customers/${rental.customerId}`}>{rental.customerName}</Link>
              </td>
              <td>{dayAndTime(rental.checkedOutAt)}</td>
              <td>
                {day(rental.dueAt)}
                {rental.extensionCount > 0 && <span className="muted"> · extended</span>}
              </td>
              <td>
                {rental.status === "overdue" && (
                  <span className="badge">
                    Overdue {rental.daysLate === 0 ? "today" : plural(rental.daysLate, "day")}
                  </span>
                )}
              </td>
              <td>
                <button onClick={() => checkIn.mutate(rental.id)}>Check in</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rentals.length === 0 && <p className="muted">No tools are out.</p>}
    </>
  );
}

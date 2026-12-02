import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import type { Customer } from "../../server/customers";
import { Problem, Title } from "../Layout";
import { type RequestError, request } from "../request";

export function Customers() {
  const [params, setParams] = useSearchParams();
  const name = (params.get("name") ?? "").trim();
  const found = useQuery<{ customers: Customer[] }, RequestError>({
    queryKey: ["customers", name],
    queryFn: () => request(`/customers?name=${encodeURIComponent(name)}`),
    enabled: name !== "",
  });
  if (found.error) return <Problem error={found.error} />;
  return (
    <>
      <Title>Customers</Title>
      <h1>Customers</h1>
      <form action={(form) => setParams({ name: String(form.get("name")) })}>
        <input type="search" name="name" defaultValue={name} placeholder="Customer name" autoFocus />{" "}
        <button>Search</button>
      </form>
      {found.data &&
        (found.data.customers.length === 0 ? (
          <p className="muted">No customers match.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Kind</th>
                <th>Phone</th>
                <th>Email</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {found.data.customers.map((customer) => (
                <tr key={customer.id}>
                  <td>
                    <Link to={`/customers/${customer.id}`}>{customer.name}</Link>
                  </td>
                  <td>{customer.kind}</td>
                  <td>{customer.phone}</td>
                  <td>{customer.email}</td>
                  <td>
                    <Link to={`/check-out?customer=${customer.id}`}>Check out</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
    </>
  );
}

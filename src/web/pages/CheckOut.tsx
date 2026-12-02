import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import type { Customer } from "../../server/customers";
import type { Tool } from "../../server/tools";
import { Problem, Title, useStaff } from "../Layout";
import { money } from "../format";
import { type RequestError, request } from "../request";

interface Options {
  customer: Customer;
  tools: Tool[];
  defaultDueDate: string;
  firstDueDate: string;
  lastDueDate: string;
}

export function CheckOut() {
  const [params] = useSearchParams();
  const customerId = params.get("customer");
  const options = useQuery<Options, RequestError>({
    queryKey: ["check-out", customerId],
    queryFn: () => request(`/customers/${customerId}/check-out`),
    enabled: customerId !== null,
  });
  if (customerId === null || options.error?.status === 404) return <Navigate to="/customers" replace />;
  if (options.error) return <Problem error={options.error} />;
  if (!options.data) return null;
  return <CheckOutForm options={options.data} />;
}

function CheckOutForm({ options }: { options: Options }) {
  const staff = useStaff();
  const navigate = useNavigate();
  const { customer, tools } = options;
  const [form, setForm] = useState({ toolId: "", dueDate: options.defaultDueDate, poNumber: "", note: "" });
  const checkOut = useMutation<{ id: number }, RequestError>({
    mutationFn: () =>
      request("/rentals", { method: "POST", body: { ...form, customerId: customer.id, toolId: Number(form.toolId) } }),
    onSuccess: ({ id }) => navigate(`/rentals/${id}`),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    checkOut.mutate();
  };
  const categories = [...new Set(tools.map((tool) => tool.category))];
  return (
    <>
      <Title>Check out</Title>
      <h1>Check out a tool</h1>
      <p>
        To <Link to={`/customers/${customer.id}`}>{customer.name}</Link> at {staff.shopName}.{" "}
        <Link to="/customers">Choose another customer</Link>
      </p>
      {checkOut.error && <p className="notice late">{checkOut.error.message}</p>}
      <form className="stacked" onSubmit={submit}>
        <label>
          Tool
          <select required value={form.toolId} onChange={(event) => setForm({ ...form, toolId: event.target.value })}>
            <option value="">Choose a tool</option>
            {categories.map((category) => (
              <optgroup key={category} label={category}>
                {tools
                  .filter((tool) => tool.category === category)
                  .map((tool) => (
                    <option key={tool.id} value={tool.id}>
                      {tool.name} ({money(tool.dailyRateCents)} a day)
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          Due date
          <input
            type="date"
            required
            value={form.dueDate}
            min={options.firstDueDate}
            max={options.lastDueDate}
            onChange={(event) => setForm({ ...form, dueDate: event.target.value })}
          />
        </label>
        <label>
          PO number
          <input
            type="text"
            value={form.poNumber}
            onChange={(event) => setForm({ ...form, poNumber: event.target.value })}
          />
        </label>
        <label>
          Note
          <textarea rows={3} value={form.note} onChange={(event) => setForm({ ...form, note: event.target.value })} />
        </label>
        <p className="muted">Tools are due back by closing time on the due date.</p>
        <button>Check out</button>
      </form>
    </>
  );
}

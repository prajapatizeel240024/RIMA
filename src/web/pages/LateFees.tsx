import { useQuery } from "@tanstack/react-query";
import type { LateFeeRow } from "../../server/reports";
import type { Shop } from "../../server/shops";
import { Problem, Title } from "../Layout";
import { money, month } from "../format";
import { type RequestError, request } from "../request";

export function LateFees() {
  const report = useQuery<{ shops: Shop[]; rows: LateFeeRow[] }, RequestError>({
    queryKey: ["late-fees"],
    queryFn: () => request("/reports/late-fees"),
  });
  if (report.error) return <Problem error={report.error} />;
  if (!report.data) return null;
  const { shops, rows } = report.data;
  const months = [...new Set(rows.map((row) => row.month))];
  return (
    <>
      <Title>Late fees</Title>
      <h1>Late fees</h1>
      <p className="muted">Late fees charged at check-in, by shop and month.</p>
      <table>
        <thead>
          <tr>
            <th rowSpan={2}>Month</th>
            {[...shops.map((shop) => shop.name), "All shops"].map((name) => (
              <th key={name} colSpan={2} className="group">
                {name}
              </th>
            ))}
          </tr>
          <tr>
            {[...shops.map((shop) => shop.name), "All shops"].flatMap((name) => [
              <th key={`${name} count`} className="amount">
                Count
              </th>,
              <th key={`${name} total`} className="amount">
                Total
              </th>,
            ])}
          </tr>
        </thead>
        <tbody>
          {months.map((yearMonth) => (
            <tr key={yearMonth}>
              <td>{month(yearMonth)}</td>
              <Cells shops={shops} rows={rows.filter((row) => row.month === yearMonth)} />
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>Total</td>
            <Cells shops={shops} rows={rows} />
          </tr>
        </tfoot>
      </table>
    </>
  );
}

function Cells({ shops, rows }: { shops: Shop[]; rows: LateFeeRow[] }) {
  const groups = [...shops.map((shop) => rows.filter((row) => row.shopName === shop.name)), rows];
  return groups.flatMap((group, index) => [
    <td key={`${index} count`} className="amount">
      {group.reduce((count, row) => count + row.count, 0)}
    </td>,
    <td key={`${index} total`} className="amount">
      {money(group.reduce((total, row) => total + row.totalCents, 0))}
    </td>,
  ]);
}

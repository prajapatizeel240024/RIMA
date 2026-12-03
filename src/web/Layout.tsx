import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, Outlet, useLocation, useOutletContext } from "react-router";
import type { Staff } from "../server/shops";
import { type RequestError, request } from "./request";

export function Layout() {
  const location = useLocation();
  const session = useQuery({ queryKey: ["session"], queryFn: () => request<{ staff: Staff | null }>("/session") });
  if (!session.data) return null;
  const { staff } = session.data;
  if (!staff && location.pathname !== "/") return <Navigate to="/" replace />;
  return (
    <>
      <header>
        <Link className="brand" to="/">
          Rental Desk
        </Link>
        {staff && (
          <>
            <nav>
              <Link to="/shop">{staff.shopName}</Link>
              <Link to="/check-out">Check out</Link>
              <Link to="/customers">Customers</Link>
              <Link to="/reports/late-fees">Late fees</Link>
              <Link to="/assistant">Assistant</Link>
              <Link to="/follow-ups">Follow-ups</Link>
            </nav>
            <span className="acting-as">
              Acting as {staff.name} · <Link to="/">Switch</Link>
            </span>
          </>
        )}
      </header>
      <main>
        <Outlet context={staff} />
      </main>
    </>
  );
}

export function useStaff(): Staff {
  return useOutletContext<Staff>();
}

export function Title({ children }: { children: string }) {
  return <title>{`${children} · Rental Desk`}</title>;
}

export function NotFound() {
  return (
    <>
      <Title>Not found</Title>
      <h1>Not found</h1>
      <p>There is nothing at this address.</p>
    </>
  );
}

export function Problem({ error }: { error: RequestError }) {
  if (error.status === 401) return <Navigate to="/" replace />;
  if (error.status === 404) return <NotFound />;
  return <p className="notice late">{error.message}</p>;
}

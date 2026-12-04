import { useIsFetching, useIsMutating, useQuery } from "@tanstack/react-query";
import { Link, NavLink, Navigate, Outlet, useLocation, useOutletContext } from "react-router";
import type { Staff } from "../server/shops";
import { type RequestError, request } from "./request";

export function Layout() {
  const location = useLocation();
  const session = useQuery({ queryKey: ["session"], queryFn: () => request<{ staff: Staff | null }>("/session") });
  // A thin bar across the top while anything is loading or saving, so a click always answers at once.
  const busy = useIsFetching() + useIsMutating() > 0;
  if (!session.data) return busy ? <div className="progress" /> : null;
  const { staff } = session.data;
  if (!staff && location.pathname !== "/") return <Navigate to="/" replace />;
  return (
    <>
      {busy && <div className="progress" />}
      <header>
        <Link className="brand" to="/">
          Rental Desk
        </Link>
        {staff && (
          <>
            <nav>
              <NavLink to="/shop">{staff.shopName}</NavLink>
              <NavLink to="/check-out">Check out</NavLink>
              <NavLink to="/customers">Customers</NavLink>
              <NavLink to="/reports/late-fees">Late fees</NavLink>
              <NavLink to="/assistant">Assistant</NavLink>
              <NavLink to="/follow-ups">Follow-ups</NavLink>
            </nav>
            <span className="acting-as">
              Acting as {staff.name} · <Link to="/">Switch</Link>
            </span>
          </>
        )}
      </header>
      <main>
        <div className="page" key={location.pathname}>
          <Outlet context={staff} />
        </div>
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

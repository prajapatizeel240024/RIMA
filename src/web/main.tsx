import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { Layout, NotFound } from "./Layout";
import { Assistant } from "./pages/Assistant";
import { AssistantMetrics } from "./pages/AssistantMetrics";
import { AssistantRun } from "./pages/AssistantRun";
import { FollowUps } from "./pages/FollowUps";
import { GoldenSet } from "./pages/GoldenSet";
import { CheckOut } from "./pages/CheckOut";
import { Customer } from "./pages/Customer";
import { Customers } from "./pages/Customers";
import { Home } from "./pages/Home";
import { LateFees } from "./pages/LateFees";
import { Rental } from "./pages/Rental";
import { Shop } from "./pages/Shop";
import "./style.css";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<Home />} />
            <Route path="shop" element={<Shop />} />
            <Route path="check-out" element={<CheckOut />} />
            <Route path="rentals/:id" element={<Rental />} />
            <Route path="customers" element={<Customers />} />
            <Route path="customers/:id" element={<Customer />} />
            <Route path="reports/late-fees" element={<LateFees />} />
            <Route path="assistant" element={<Assistant />} />
            <Route path="assistant/metrics" element={<AssistantMetrics />} />
            <Route path="assistant/runs/:id" element={<AssistantRun />} />
            <Route path="assistant/evals" element={<GoldenSet />} />
            <Route path="follow-ups" element={<FollowUps />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);

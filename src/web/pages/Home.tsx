import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { Shop, Staff } from "../../server/shops";
import { Title } from "../Layout";
import { timeOfDay } from "../format";
import { request } from "../request";

export function Home() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const people = useQuery({ queryKey: ["staff"], queryFn: () => request<{ shops: Shop[]; staff: Staff[] }>("/staff") });
  const choose = useMutation({
    mutationFn: (staffId: number) => request<{ staff: Staff }>("/session", { method: "POST", body: { staffId } }),
    onSuccess: (session) => {
      queryClient.setQueryData(["session"], session);
      navigate("/shop");
    },
  });
  if (!people.data) return null;
  return (
    <>
      <Title>Choose a shop</Title>
      <h1>Tallgrass Tool Rental</h1>
      <p>Choose your shop and who you are.</p>
      <div className="shops">
        {people.data.shops.map((shop) => (
          <section className="shop" key={shop.id}>
            <h2>{shop.name}</h2>
            <p className="muted">
              Mon to Sat, {timeOfDay(shop.opensAt)} to {timeOfDay(shop.closesAt)}
            </p>
            <div className="staff">
              {people.data.staff
                .filter((person) => person.shopId === shop.id)
                .map((person) => (
                  <button key={person.id} onClick={() => choose.mutate(person.id)}>
                    {person.name}
                    {person.role === "shop_lead" && <span className="muted"> (shop lead)</span>}
                  </button>
                ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

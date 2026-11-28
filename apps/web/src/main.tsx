import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/atkinson-hyperlegible-next/index.css";
import { App } from "./App.js";
import "./console.css";

const root = document.getElementById("root");
if (!root) throw new Error("Missing console root");

const client = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
});
const completion =
  /^#\/step-up\/(s\.[A-Za-z0-9_-]{43})\/(done|failed|claim)$/.exec(
    location.hash,
  );
if (completion?.[1]) {
  const channel = new BroadcastChannel(completion[1]);
  channel.postMessage(completion[2]);
  channel.close();
  window.close();
} else
  createRoot(root).render(
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>,
  );

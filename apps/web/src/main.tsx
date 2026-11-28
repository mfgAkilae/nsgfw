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
createRoot(root).render(
  <QueryClientProvider client={client}>
    <App />
  </QueryClientProvider>,
);

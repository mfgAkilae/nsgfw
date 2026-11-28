import { createRoot } from "react-dom/client";

const root = document.getElementById("root");
if (!root) throw new Error("Missing console root");
createRoot(root).render(<h1>nsgfw</h1>);

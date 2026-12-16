import { connect } from "./client.ts";
import { shirt } from "./shirt.ts";
import "./frontend.css";
const api = connect(() => void refresh()),
  root = document.getElementById("root")!;
root.innerHTML = `<main><h1>Stock board</h1><div class="cards" id="stock"></div>
  <footer><p role="status"></p><button>Refresh stock</button></footer></main>`;
const button = root.querySelector("button")!,
  status = root.querySelector<HTMLElement>('[role="status"]')!;
let changedWhileReading = false;
async function refresh() {
  if (button.disabled) {
    changedWhileReading = true;
    return;
  }
  changedWhileReading = false;
  button.disabled = true;
  try {
    const items = await api.invoke("listItems"),
      cards = root.querySelector("#stock")!;
    cards.replaceChildren();
    for (const item of items) {
      const article = document.createElement("article"),
        heading = document.createElement("h2"),
        count = document.createElement("p");
      heading.textContent = item.name;
      count.textContent = `${item.remaining} available`;
      article.dataset.itemId = item.id;
      article.append(shirt(), heading, count);
      cards.append(article);
    }
    status.textContent = "Stock updated";
  } catch (error) {
    status.textContent = (error as Error).message;
  } finally {
    button.disabled = false;
    if (changedWhileReading) void refresh();
  }
}
button.addEventListener("click", () => void refresh());
void refresh();

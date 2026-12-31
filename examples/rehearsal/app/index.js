import { copyText, createAppClient, mutationKey } from "dohc/app";
import { mount } from "./desk.js";
import "./stage.css";

const client = createAppClient();
void mount(document.getElementById("root"), {
  read: (input) => client.read("takes", input),
  keep: async (input, key) => (await client.invoke("keep", input, key)).result,
  key: () => mutationKey("take"),
  copy: copyText,
});

// Runs in the recipient's browser, including file://. Nothing leaves the tab
// except a local download started by its reader.
(() => {
  const { id, format, limit } = document.querySelector("main").dataset;
  const original = document.getElementById("original").textContent;
  const draft = document.getElementById("draft");
  const save = document.getElementById("save");
  const confirm = document.getElementById("confirm");
  const status = document.querySelector('[role="status"]');
  let confirmed = original;
  let offered;

  function check() {
    const reply = draft.value;
    const bytes = new Blob([reply]).size;
    const problem =
      !reply.trim() ||
      /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u2028\u2029\uD800-\uDFFF]/u.test(reply)
        ? "Use one nonempty paragraph without line breaks."
        : bytes > Number(limit)
          ? `This paragraph uses ${bytes} bytes. The limit is ${limit} bytes.`
          : "";
    save.disabled = !!problem || reply === original;
    status.textContent = problem;
    confirm.hidden = true;
    offered = undefined;
  }

  draft.value = original;
  draft.oninput = check;
  save.onclick = () => {
    check();
    if (save.disabled) return;
    const reply = draft.value;
    const file = new Blob([JSON.stringify({ format, id, original, reply })], {
      type: "application/json",
    });
    const link = document.createElement("a");
    link.download = "Paragraph.reply.json";
    try {
      link.href = URL.createObjectURL(file);
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      link.click();
    } catch {
      status.textContent = "Couldn’t start a download. Copy your words before closing this tab.";
      return;
    }
    // Browsers don't report a cancelled download. Never promise it arrived.
    offered = reply;
    status.textContent = "Look for Paragraph.reply.json in your downloads. Missing? Save again.";
    confirm.hidden = false;
  };
  confirm.onclick = () => {
    if (offered !== draft.value) return;
    confirmed = offered;
    confirm.hidden = true;
    status.textContent = "Send Paragraph.reply.json to the person who gave you this paragraph.";
    save.focus();
  };
  window.addEventListener("beforeunload", (event) => {
    if (draft.value !== original && draft.value !== confirmed) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  check();
  document.querySelector("section").hidden = false;
})();

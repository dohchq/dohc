// Sends the address to Loops, our email service, without leaving the page.

type Outcome = "succeeded" | "failed" | "rate_limited";

async function failure(response: Response): Promise<{ outcome: Outcome; message: string } | null> {
  if (response.status === 429)
    return {
      outcome: "rate_limited",
      message: "Too many requests from this network. Try again in a few minutes.",
    };
  const result = (await response.json().catch(() => null)) as { success?: unknown } | null;
  if (response.status === 200 && result?.success === true) return null;
  return {
    outcome: "failed",
    message: "Could not send your request. Check the email address and try again.",
  };
}

const report = (outcome: Outcome) =>
  void document.dispatchEvent(new CustomEvent("dohc:waitlist-submitted", { detail: { outcome } }));

export function startWaitlist(form: HTMLFormElement) {
  const status = form.querySelector<HTMLElement>("[data-waitlist-status]")!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const label = submit.textContent;
  let pending = false;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending) return;
    pending = true;
    form.dataset.state = "pending";
    submit.setAttribute("aria-disabled", "true");
    submit.textContent = "Sending…";
    status.textContent = "Sending your request…";
    try {
      const response = await fetch(form.action, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(
          new FormData(form) as unknown as Record<string, string>,
        ).toString(),
        signal: AbortSignal.timeout?.(10000),
      });
      const result = await failure(response);
      const focused = form.contains(document.activeElement);
      form.dataset.state = result ? "error" : "joined";
      status.textContent = result?.message ?? "You're on the list.";
      report(result?.outcome ?? "succeeded");
      // Success hides the field; keep a keyboard user in place without pulling anyone else back.
      if (!result && focused) status.focus();
    } catch {
      form.dataset.state = "error";
      status.textContent = "Could not send your request. Check your connection and try again.";
      report("failed");
    } finally {
      pending = false;
      submit.removeAttribute("aria-disabled");
      submit.textContent = label;
    }
  });
}

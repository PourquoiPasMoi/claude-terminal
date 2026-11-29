// A small "are you sure?" box in the app's style (the same look as the quit
// confirmation). Resolves true only when the risky button is pressed.

export interface ConfirmOptions {
  title: string;
  text: string;
  /** Label of the risky button, e.g. "REMOVE". */
  action: string;
  cancel?: string;
}

export function confirmBox(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const shade = document.createElement("div");
    shade.className = "confirm-shade";
    const box = document.createElement("div");
    box.className = "confirm-box";
    box.setAttribute("role", "alertdialog");
    const title = document.createElement("b");
    title.textContent = options.title;
    const text = document.createElement("p");
    text.textContent = options.text;
    const row = document.createElement("div");
    row.className = "confirm-actions";
    const finish = (yes: boolean) => {
      shade.remove();
      resolve(yes);
    };
    const keep = document.createElement("button");
    keep.type = "button";
    keep.className = "primary";
    keep.textContent = options.cancel ?? "CANCEL";
    keep.addEventListener("click", () => finish(false));
    const go = document.createElement("button");
    go.type = "button";
    go.className = "danger";
    go.textContent = options.action;
    go.addEventListener("click", () => finish(true));
    row.append(keep, go);
    box.append(title, text, row);
    shade.append(box);
    shade.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        finish(false);
      }
    });
    // A click on the dark area around the box cancels too.
    shade.addEventListener("click", (event) => {
      if (event.target === shade) finish(false);
    });
    document.body.append(shade);
    // Cancel has the focus, so Enter never removes anything by accident.
    keep.focus();
  });
}

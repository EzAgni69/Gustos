const $ = (id) => document.getElementById(id);
const mode = () => document.querySelector('input[name="mode"]:checked').value;
let folder = "";

for (const radio of document.querySelectorAll('input[name="mode"]')) {
  radio.addEventListener("change", () => {
    $("import").hidden = mode() !== "import";
    $("new").hidden = mode() !== "new";
    $("error").textContent = "";
  });
}

$("choose").addEventListener("click", async () => {
  const picked = await window.gustoSetup.chooseFolder();
  if (!picked) return;
  folder = picked;
  $("folder").textContent = picked;
  $("error").textContent = "";
});

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("error").textContent = "";
  $("submit").disabled = true;
  $("submit").textContent = mode() === "import" ? "Moving your data…" : "Checking…";
  const result = await window.gustoSetup.finish({
    mode: mode(),
    folder,
    outletId: $("outletId").value,
    posKey: $("posKey").value,
    startWithComputer: $("startWithComputer").checked,
    fullScreen: $("fullScreen").checked,
  });
  if (result.ok) return; // the window closes
  $("error").textContent = result.message;
  $("submit").disabled = false;
  $("submit").textContent = "Start Gusto POS";
});

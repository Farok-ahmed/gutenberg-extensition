const btn    = document.getElementById("replaceBtn");
const status = document.getElementById("status");

btn.addEventListener("click", async () => {
  const findText      = document.getElementById("findText").value;
  const replaceText   = document.getElementById("replaceText").value;
  const caseSensitive = document.getElementById("caseSensitive").checked;

  if (!findText) {
    setStatus("Please enter the text to find.", "error");
    return;
  }

  btn.disabled = true;
  setStatus("Working…", "info");

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  if (!tab) {
    setStatus("No active tab found.", "error");
    btn.disabled = false;
    return;
  }

  chrome.tabs.sendMessage(
    tab.id,
    { action: "replaceText", findText, replaceText, caseSensitive },
    (response) => {
      btn.disabled = false;

      if (chrome.runtime.lastError) {
        setStatus(
          "Could not reach the editor. Make sure you are on a WordPress Gutenberg editor page.",
          "error"
        );
        return;
      }

      if (!response || !response.success) {
        setStatus(response?.error || "An unexpected error occurred.", "error");
        return;
      }

      const { count, method, blocksChecked, blocksUpdated, scanned } = response;

      if (count === 0) {
        // Diagnostic message so the user knows where the extension looked
        if (method === "api") {
          setStatus(
            `"${findText}" not found. Checked ${blocksChecked} block(s) via block API.`,
            "warn"
          );
        } else {
          setStatus(
            `"${findText}" not found. Scanned ${scanned} text node(s) via DOM fallback.`,
            "warn"
          );
        }
        return;
      }

      if (method === "api") {
        setStatus(
          `Replaced ${count} occurrence(s) in ${blocksUpdated} block(s). Click Update in WordPress.`,
          "success"
        );
      } else {
        setStatus(
          `Replaced ${count} occurrence(s) via DOM. Click Update in WordPress.`,
          "success"
        );
      }
    }
  );
});

function setStatus(msg, type) {
  status.textContent = msg;
  status.className   = type; // success | error | info | warn
}

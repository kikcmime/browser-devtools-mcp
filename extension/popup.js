const dot = document.getElementById("dot");
const statusText = document.getElementById("statusText");
const reconnectBtn = document.getElementById("reconnectBtn");

function refreshStatus() {
  chrome.runtime.sendMessage({ type: "get_status" }, (res) => {
    if (chrome.runtime.lastError) {
      dot.classList.remove("connected");
      statusText.textContent = "Disconnected";
      return;
    }
    if (res?.connected) {
      dot.classList.add("connected");
      statusText.textContent = "Connected";
    } else {
      dot.classList.remove("connected");
      statusText.textContent = "Disconnected";
    }
  });
}

reconnectBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "reconnect" });
  setTimeout(refreshStatus, 1000);
});

refreshStatus();

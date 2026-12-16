if (new URLSearchParams(location.search).get("panel") === "alert") {
  void import("./alert-panel");
} else {
  void import("./main");
}

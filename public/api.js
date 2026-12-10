"use strict";

window.createPanelApi = function createPanelApi(onUnauthorized) {
  async function request(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { "Content-Type": "application/json", ...options.headers }
    });
    const body = await response.json();
    if (response.status === 401) onUnauthorized();
    if (!response.ok) throw new Error(body.error || "No se pudo completar la operación.");
    return body;
  }

  async function uploadRequest(url, file, contentType = "application/java-archive") {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: file
    });
    const body = await response.json();
    if (response.status === 401) onUnauthorized();
    if (!response.ok) throw new Error(body.error || "No se pudo subir el archivo.");
    return body;
  }

  return { request, uploadRequest };
};

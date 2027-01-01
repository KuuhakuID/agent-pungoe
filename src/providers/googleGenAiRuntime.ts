import * as googleGenAiApi from "@earendil-works/pi-ai/api/google-generative-ai";

declare global {
  interface Window {
    pungoeAiGoogleGenAiApi?: typeof googleGenAiApi;
  }
}

window.pungoeAiGoogleGenAiApi = googleGenAiApi;

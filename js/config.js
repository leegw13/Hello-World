export const LANGUAGES = {
  id: {
    dataUrl: "./data/indonesia.json",
    title: "Halo Indonesia",
    country: "인도네시아",
    label: "Bahasa Indonesia",
    targetKey: "id",
    historyKey: "helloworld-id-history",
    translateCode: "id"
  },
  vi: {
    dataUrl: "./data/vietnam.json",
    title: "Xin chào Việt Nam",
    country: "베트남",
    label: "Tiếng Việt",
    targetKey: "vi",
    historyKey: "helloworld-vi-history",
    translateCode: "vi"
  }
};

export function resolveLanguage() {
  const requested = new URLSearchParams(location.search).get("lang") || document.documentElement.dataset.lang;
  return Object.hasOwn(LANGUAGES, requested) ? requested : "id";
}

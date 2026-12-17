import { DiffEngine } from "./engine";
const engine = new DiffEngine();
self.onmessage = ({ data: { generation, left, right, options } }) => {
  try {
    self.postMessage({
      generation,
      result: engine.compare(left, right, options),
    });
  } catch (e) {
    self.postMessage({ generation, error: String(e) });
  }
};

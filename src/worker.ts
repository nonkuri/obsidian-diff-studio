import { DiffEngine, type WorkerReply, type WorkerRequest } from "./engine";
const engine = new DiffEngine();
const reply = (message: WorkerReply) => self.postMessage(message);
self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  const { generation, left, right, options } = data;
  try {
    reply({ generation, result: engine.compare(left, right, options) });
  } catch (e) {
    reply({ generation, error: String(e) });
  }
};

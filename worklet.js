// Hands raw mic samples to the page, 1024 at a time, every channel.
class Mic extends AudioWorkletProcessor {
  process([input]) {
    if (!input.length) return true;
    if (this.buf?.length !== input.length) {
      this.buf = input.map(() => new Float32Array(1024));
      this.fill = 0;
    }
    input.forEach((channel, c) => this.buf[c].set(channel, this.fill));
    this.fill += input[0].length;
    if (this.fill >= 1024) {
      this.port.postMessage(this.buf);
      this.buf = null;
    }
    return true;
  }
}
registerProcessor('mic', Mic);

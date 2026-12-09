import { cyan, green, red, yellow } from './colors';
import { getLoggerConfig } from './logger';
import { isStructuredOutput, type OutputFormat } from './output';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const FRAME_INTERVAL_MS = 80;

export interface SpinnerOptions {
  stream?: NodeJS.WritableStream;
  quiet?: boolean;
  outputFormat?: OutputFormat;
  isTTY?: boolean;
}

export class Spinner {
  private text: string;
  private readonly stream: NodeJS.WritableStream;
  private readonly explicitQuiet?: boolean;
  private readonly explicitOutputFormat?: OutputFormat;
  private readonly explicitIsTTY?: boolean;
  private timer: NodeJS.Timeout | undefined;
  private frameIndex = 0;
  private active = false;

  constructor(text = '', opts: SpinnerOptions = {}) {
    this.text = text;
    this.stream = opts.stream ?? process.stderr;
    this.explicitQuiet = opts.quiet;
    this.explicitOutputFormat = opts.outputFormat;
    this.explicitIsTTY = opts.isTTY;
  }

  private isSuppressed(): boolean {
    const cfg = getLoggerConfig();
    const quiet = this.explicitQuiet ?? (cfg.level === 'error' || cfg.level === 'silent');
    const outputFormat = this.explicitOutputFormat ?? cfg.outputFormat;
    return quiet || isStructuredOutput(outputFormat);
  }

  private canAnimate(): boolean {
    if (this.isSuppressed()) {
      return false;
    }
    if (this.explicitIsTTY !== undefined) {
      return this.explicitIsTTY;
    }
    return Boolean((this.stream as NodeJS.WriteStream).isTTY);
  }

  private clearLine(): void {
    if (this.canAnimate()) {
      this.stream.write('\r\x1b[2K');
    }
  }

  private renderFrame(): void {
    const frame = SPINNER_FRAMES[this.frameIndex % SPINNER_FRAMES.length];
    this.frameIndex++;
    this.stream.write(`\r\x1b[2K${cyan(frame)} ${this.text}`);
  }

  start(text?: string): this {
    if (text !== undefined) {
      this.text = text;
    }
    this.stop();

    if (this.isSuppressed()) {
      return this;
    }

    this.active = true;
    if (this.canAnimate()) {
      this.frameIndex = 0;
      this.renderFrame();
      this.timer = setInterval(() => {
        if (this.active) {
          this.renderFrame();
        }
      }, FRAME_INTERVAL_MS);
      if (typeof this.timer.unref === 'function') {
        this.timer.unref();
      }
    } else if (this.text) {
      this.stream.write(`… ${this.text}\n`);
    }

    return this;
  }

  update(text: string): this {
    this.text = text;
    if (!this.active || this.isSuppressed()) {
      return this;
    }
    if (this.canAnimate()) {
      this.renderFrame();
    }
    return this;
  }

  succeed(text?: string): this {
    const msg = text ?? this.text;
    this.stop();
    if (!this.isSuppressed() && msg) {
      this.stream.write(`${green('✔')} ${msg}\n`);
    }
    return this;
  }

  fail(text?: string): this {
    const msg = text ?? this.text;
    this.stop();
    const cfg = getLoggerConfig();
    const outputFormat = this.explicitOutputFormat ?? cfg.outputFormat;
    if (cfg.level !== 'silent' && !isStructuredOutput(outputFormat) && msg) {
      this.stream.write(`${red('✖')} ${msg}\n`);
    }
    return this;
  }

  warn(text?: string): this {
    const msg = text ?? this.text;
    this.stop();
    if (!this.isSuppressed() && msg) {
      this.stream.write(`${yellow('⚠')} ${msg}\n`);
    }
    return this;
  }

  stop(): this {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.active) {
      this.clearLine();
      this.active = false;
    }
    return this;
  }
}

export function createSpinner(text = '', opts?: SpinnerOptions): Spinner {
  return new Spinner(text, opts);
}

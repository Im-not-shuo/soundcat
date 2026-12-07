# SoundCat Python CLI server

Python 3.8 or newer and NumPy 1.24 or newer are required. All other Python modules are from
the standard library. Run from a terminal on Windows or Linux:

```sh
python -m pip install -r requirements.txt
cd scserver
python soundcat_server.py
```

The complete server is the single script `scserver/soundcat_server.py`.
Copy that file to any directory to deploy it; no other project Python files
are required. Install NumPy with `python -m pip install numpy` if you are not
using this repository's `requirements.txt`. The script does not extract or
generate helper modules. Commands below assume the
current directory is `scserver/`; from the repository root, use
`python scserver/soundcat_server.py` with the same options instead.

With no arguments, the command starts a detached half-duplex server and returns
to the shell without any console output. The server opens the default audio
input and output at 48 kHz and continues after the launching terminal closes.
Windows uses a detached process without a new console window; Linux uses a
separate process session. Select **half-duplex** in the existing browser client.
Protocol v14 supports file listing, downloads, uploads, automatic tuning,
adaptive modulation/window sizes, missing-packet repair, and close/cancel
handshakes. The server is silent until a client requests a response.

Use `-v` (or `--verbose`) for foreground spectra, percentages and status:

```sh
python soundcat_server.py -v
```

Stop an existing background server before switching to foreground operation:

```sh
python soundcat_server.py --stop
python soundcat_server.py -v
```

`--stop` waits up to 10 seconds for audio and file cleanup and is silent by
default; add `-v` for confirmation or errors. Repeated background launches do
not start another server in the same directory. `-v` refuses to start if a
server already holds the audio service lock. Foreground operation also stops
with Ctrl+C. Background startup/runtime errors are written to
`soundcat_server.log` beside the entry script. The launching command returning
success means the process was spawned, not that audio initialization succeeded;
check this log or start with `-v` to diagnose device problems.

The `.soundcat-server.*` files hold the instance lock and shutdown state;
leave them in place while the server is running. A stale state from an earlier
crash cannot cause `--stop` to kill a different process. This is a detached
process, not an installed OS service: it does not automatically start on boot.
`--config` and simplex file/feedback selection retain their required input
prompts. Live transfer data is printed only with `-v`.

## Half-duplex resume from a block

The browser client provides one **起始块（上传 / 下载）** input
in half-duplex mode. The default is **1**, which sends the whole file.
For example, select **3** to continue from packet 33, after the first two
16-packet blocks. The same value applies to uploads and downloads; file listings
always start from block 1. No Python server command-line switch is needed:
the client negotiates the requested start block with either server.

Resume uses the receiver's retained prefix. After cancelling or interrupting
a transfer, keep the original source file unchanged and use the next block
shown by the receiver. The file name, size, packet count, and CRC32 must match,
and every packet before the requested block must be available. A missing
prefix, changed file, or out-of-range block is rejected before any resumed
data is sent. Both sides need the updated resume implementation.

The browser retains up to four incomplete files in memory, including when
listening stops or its transport node is recreated. **Keep the receiving
page open: refreshing or closing it clears these prefixes.** The page shows
the retained packet count and the next resumable block. Changing audio
parameters or getting a new file list does not erase partial receipts.

The Python server retains incomplete half-duplex uploads in
`in/.soundcat-partials/`. Data and checkpoint metadata are flushed before
acknowledging a receive window and on orderly shutdown, so these uploads
can resume after a server restart. The stop/cancel status reports the next
resumable block. Successful receipt removes the checkpoint and saves the
fully verified original file in `in/`. Starting from block 1 replaces the
checkpoint for that same file. Unneeded checkpoints may be removed from
`.soundcat-partials/` while the server is stopped.

Resume preserves original packet and block numbers, missing-packet repair,
and whole-file CRC verification. Progress includes the retained prefix;
ETA accounts only for the remaining work. Later partial data is discarded
when restarting at an earlier block. Full-duplex and simplex operation are
unchanged; simplex continues to use feedback codes for selected chunks.

The browser interface uses Chinese; the Python CLI uses English.
The browser connection status shows **已接收包数 X/Y** on the receiver,
or **已发送包数 X/Y** and **已确认包数 X/Y** on the sender.
Incomplete half-duplex file transfers also show **续传起始块 N**,
based on the continuous received or acknowledged prefix. Cumulative packet
counts can include packets beyond a gap, so use the suggested resume block
instead of calculating it from those counts. Receivers retain packet counts
and resume hints after cancellation. Transferred block counts are not shown.

`in/`, `out/`, and `soundcat_config.json` are inside `scserver/`, beside
`soundcat_server.py`, regardless of the current working directory. Logs and
background control files also live there. They are created as needed.
If upgrading from the old root-level entry point, stop that server before
updating and move any existing `in/`, `out/`, and `soundcat_config.json` into
`scserver/` to keep the same files and settings.
When moving the standalone script elsewhere, move those data directories and
settings alongside it to retain them. Logs and background control files use
the script's new directory. Stop a running server before moving it.
The shared list is refreshed from regular files directly inside `out/` on
each list request. Subdirectories and symbolic links are excluded. Received
files are verified with CRC32 before being saved in `in/`; existing files
are preserved by adding a numbered suffix. Unsafe Windows file-name
characters are replaced on receipt. Files must be smaller than 4 GiB.

## Simplex

Configure once using the English terminal prompts:

```sh
python soundcat_server.py --config
python soundcat_server.py -v --simplex
```

Settings include the simplex direction/file, frequency band, FFT size,
cyclic prefix, modulation, FEC, output gain, audio devices, and display rate.
The default simplex profile is 2000-8000 Hz, FFT 2048, CP 1/2, QPSK, FEC 1/2.
Both ends must select the same profile. Half-duplex data profiles are
negotiated by the client; the contact channel is fixed by protocol v14.

Select a file explicitly, or receive without transmitting acknowledgements:

```sh
python soundcat_server.py -v --simplex --file example.zip
python soundcat_server.py -v --simplex --receive
```

With no selected file, a single file in `out/` is selected automatically;
multiple files produce a numbered selection prompt. Simplex sends one file
per invocation. After every send, the program offers a feedback input; `-v`
adds the live dashboard and inline editing. Paste the receiver's
`SC1-XXXXXXXX:2,5-7` code to resend those
chunks. An empty line finishes. Backspace edits; Ctrl+U clears; Ctrl+C stops.
The prompt remains available after each retransmission. A pipe can supply
one feedback code per line; EOF finishes.

Feedback may also be supplied on launch:

```sh
python soundcat_server.py --simplex "SC1-1234ABCD:2,5-7"
python soundcat_server.py --simplex "2,5-7" --file example.zip
```

Full feedback codes are checked against the original file name, size, and
checksum. With no configured/explicit file, a full code selects the matching
file from `out/`. Keep the original file unchanged for retries. Chunk
numbers are one-based; a chunk contains 16 packets, each carrying up to
1024 bytes. The receiver displays missing chunk ranges even when packet 1
has not arrived. Incomplete reception is retained while the process runs;
restart reception from the beginning after exiting.

Configuration can also be loaded from JSON and saved as the default:

```sh
python soundcat_server.py --config settings.json
python soundcat_server.py --config settings.json --simplex --file example.zip
```

Example `settings.json` (omitted top-level settings use defaults):

```json
{
  "spec": {"low": 2000, "high": 8000, "fft": 2048, "cp": 3, "mode": 2, "fec": 0},
  "gain": 0.77,
  "direction": "send",
  "file": "",
  "input_device": "default",
  "output_device": "default",
  "refresh": 0.15
}
```

| Field | Values |
| --- | --- |
| `low`, `high` | Integer Hz, 100 <= low < high <= 22000, at least 32 carriers |
| `fft` | 512, 1024, 2048, 4096 |
| `cp` | 0: 1/8, 1: 1/4, 2: 3/8, 3: 1/2, 4: 1/16, 5: 1/32 |
| `mode` | 0: BPSK, 2: QPSK, 4: 16-QAM, 5: 64-QAM, 6: 256-QAM, 7: 1024-QAM, 8: 4096-QAM |
| `fec` | 0: 1/2, 1: 2/3, 2: 3/4, 3: 5/6 |
| `gain` | Greater than 0 and at most 1 |
| `refresh` | 0.05 through 5 seconds |
| `capture_backend` | Default when omitted: `wasapi` on Windows, `auto` on Linux. `wasapi`: require RAW; `auto`: allow WinMM fallback on Windows, use ALSA on Linux; `winmm`: legacy Windows capture |

## Audio and display

The implementation calls native system APIs through `ctypes`: Windows
[WASAPI](https://learn.microsoft.com/en-us/windows/win32/coreaudio/capturing-a-stream)
for RAW input, [WinMM](https://learn.microsoft.com/en-us/windows/win32/multimedia/waveform-functions)
for output and fallback input, and Linux
[ALSA](https://www.alsa-project.org/alsa-doc/alsa-lib/group___p_c_m.html).
No sounddevice, PyAudio, SciPy, external audio executable, or GUI is used.
On Windows, RAW capture opens the default console-role recording endpoint;
WinMM fallback uses WAVE_MAPPER. Custom devices may be selected by decimal ID
or name. Name matching is case-insensitive: an exact match takes precedence,
then a unique partial match is accepted. Ambiguous names list their matching
IDs instead of choosing an arbitrary input. Names such as `Realtek(R) Audio`
may match both a microphone and stereo mix; in that case use the desired ID.
List Windows devices without starting a server, then select the same input
used by the browser **server** (IDs below are examples):

```sh
python soundcat_server.py --list-devices
python soundcat_server.py --stop
python soundcat_server.py -v --input-device 1
python soundcat_server.py -v --input-device "KT USB Audio"
```

`--input-device` overrides the saved setting for that invocation and is also
forwarded to detached launches. Use `--config` to save a device choice.
The foreground display reports the capture backend and actual input ID/name.
Explicit WinMM input IDs/names are mapped to WASAPI endpoint IDs, so changing
backends keeps the same selected device. The default WASAPI endpoint is mapped
back to its WinMM ID/name when available; otherwise its endpoint ID is shown.
Device IDs may change after reconnecting hardware.
Linux requires the system `libasound` runtime and a working ALSA `default`
capture/playback route (including an ALSA route to PipeWire/PulseAudio).
Custom Linux settings accept ALSA PCM names. Input/output remain open for
the lifetime of the server. OS microphone access must be enabled.

Windows defaults to `capture_backend: wasapi`: require WASAPI RAW input and
report an error if RAW initialization fails. No capture-backend argument is
needed. The persistent dashboard line shows
`WASAPI RAW enabled; native 48 kHz capture.` after successful initialization.
Explicitly select `--capture-backend auto` to allow WinMM fallback; in that
mode the dashboard shows `WinMM fallback:` with the failure reason if needed.
An existing saved `capture_backend` setting still takes precedence over the
platform default. Remove that field to adopt the new default, or set it to
`wasapi` on Windows. RAW requests unprocessed capture from the driver;
support depends on Windows and the device driver. It requires Windows 8.1 or
newer. It does not guarantee the microphone's acoustic frequency response.

For a controlled comparison on the same device, require RAW explicitly:

```sh
python soundcat_server.py --stop
python soundcat_server.py -v --capture-backend wasapi --input-device 0
```

Use the input ID from `--list-devices`. `--capture-backend wasapi` fails with
an English error if RAW initialization is unavailable, instead of reverting
to WinMM. To compare with the previous capture path, use
`--capture-backend winmm` with the same input ID. Both options are forwarded
to detached launches; `--config` saves the chosen backend. Linux uses `auto`
and retains ALSA capture.

WASAPI uses the endpoint's native shared-mode format and requires 48000 Hz.
If the error reports another rate, change the recording device's Windows
default format to 48000 Hz and retry. RAW capture does not silently resample
a lower-bandwidth input. It supports native Float32/Float64 and PCM8/16/24/32,
including extensible formats, converts to float32, and averages channels
for the mono decoder. All COM operations run on the capture thread; packet
discontinuities after the first packet reset decoder synchronization. A flag
on the initial packet does not indicate a break in previously received audio
and is ignored without discarding its samples. Later discontinuities show
`Input discontinuity #N; resynchronizing.` for two seconds, then restore the
session status. The count increases on each event; a retained status line
does not by itself establish a continuing capture failure.

WinMM capture prefers 32-bit floating-point samples to avoid discarding
low-level high-order QAM detail before decoding. It requests
[IEEE float input with direct format handling](https://learn.microsoft.com/en-us/windows/win32/api/mmeapi/nf-mmeapi-waveinopen)
and falls back to PCM16 when that format is unsupported. Linux tries Float32,
PCM32, then PCM16. Output remains PCM16. This preserves the precision offered
by the audio driver; it cannot recover detail already lost in the device or
system audio processing. With `-v`, the dashboard shows the selected input
format, probe parameters, and verified upload packet counts. Re-run browser
auto-negotiation after changing versions or audio settings. If upload remains
slower than with a browser server, compare both negotiated profiles and check
the displayed capture format, input level, and the OS capture processing.
`Float32 / 48 kHz` describes the stream format; it does not certify an
unprocessed microphone path. WinMM's direct-format flag disables ACM format
conversion, not all device/system effects. Windows distinguishes
[raw capture from other signal-processing modes](https://learn.microsoft.com/en-us/windows-hardware/drivers/audio/audio-signal-processing-modes).
If comparing high-frequency reception, transmit the same fixed 2-22 kHz signal
to both servers. Later negotiation candidates using 2-8 or 2-10 kHz contain no
carriers above those limits. The Python plot now extends to -100 dBFS like the
browser plot, so signals below the former -72 dBFS display floor are visible.
The Python spectrum now follows the browser analyser's scaling and windowing.
Compare against the browser's original input trace, not its optional filtered
trace. An empty plot alone is not proof of a capture cutoff.

With `-v`, the compact English dashboard refreshes input/output frequency spectra,
percentage, ETA, `Block current/total`, and `Packet current/total`, with no
progress bar. The spectra use compact, side-by-side Cartesian bar charts:
`IN (Input)` on the left and `OUT (Output)` on the right. Both use the same
axes and aligned ticks. The horizontal axis runs from 0 to 24 kHz;
the vertical axis runs from -100 to 0 dBFS. Each solid block (`U+2588`) column rises from the
bottom to the strongest FFT component in that frequency column: farther
right means higher frequency, and taller bars mean a stronger signal.
Streams whose encoding cannot represent the block character use `#` instead.
Levels follow Web Audio AnalyserNode: 4096-point FFT, periodic Blackman window,
FFT divided by 4096 without single-sided gain correction, and magnitude
smoothing with coefficient 0.65 at 20 analysis updates per second of audio.
Analysis advances with received samples, independently of the terminal refresh
interval and capture packet sizes. The bin-centered full-scale sine reading
settles at approximately -13.6 dBFS, matching the browser analyser convention;
these are spectrum-bin levels, not acoustic sound-pressure levels or total
noise power. Silence decays through the smoothing filter; samples older than
0.4 seconds leave an empty grid. A gap also resets the analysis history.
Terminal columns combine more FFT bins than browser pixels and retain their
maximum, so the coarse bars can still appear higher for broadband noise.
This display change does not filter captured audio or change modem decoding.
Each chart is at most 44 characters wide. The plots resize with the terminal
while keeping feedback entry visible; use at least 60 terminal columns and
enough rows to show both plots with their axes.
The input spectrum represents captured PCM; the output
spectrum represents this program's outgoing PCM, not a system-wide loopback
recording of other applications. During half-duplex playback, microphone
capture continues for the spectrum while protocol decoding is muted to
avoid receiving the server's own frames.

Block/packet positions refer to the whole file; simplex repair percentage
refers to the selected repair packets. Half-duplex percentage counts
confirmed packets. ETA includes packet duration and estimated acknowledgement
overhead, and switches to `waiting` if progress stalls. Unicode file names
are preserved on the wire/disk, but escaped as ASCII in the terminal. ANSI
terminals refresh in place; redirected output uses periodic plain-text
snapshots. Ctrl+C restores terminal settings and closes audio/files.

## Validation

```sh
python -m unittest discover -s tests -p 'test_python*.py' -v
```

The interoperability tests additionally require Node.js, already used by
this repository's browser tests. Node.js is not a runtime dependency of the
Python server. Automated tests cover wire compatibility and simulated
transfers; real microphone/speaker tests are still necessary on each target
machine and audio route.
## Cython 发行包（Linux / Windows）

在目标系统安装 Python 3.12、C 编译器（Linux：GCC 与 Python 开发头文件；Windows：Visual Studio Build Tools 的“使用 C++ 的桌面开发”），然后在仓库根目录运行：

```sh
python -m venv .local/build-env
# Linux
.local/build-env/bin/python -m pip install -r requirements-build.txt
.local/build-env/bin/python tools/build_release.py
# Windows PowerShell
.local/build-env/Scripts/python.exe -m pip install -r requirements-build.txt
.local/build-env/Scripts/python.exe tools/build_release.py
```

产物为 `dist/<系统>-<架构>/python.zip`，解压后需保留整个 `python/` 目录及 `_internal/` 依赖目录。无需在目标电脑安装 Python 或 NumPy。Linux 仍需要系统 ALSA 库；不能保证在比构建系统更旧的 glibc 上运行。Windows 包必须在 Windows 上编译，Linux 包必须在 Linux 上编译，CPU 架构也需匹配。

`.github/workflows/python-release.yml` 提供 Linux x86_64 和 Windows x64 的独立构建与测试，可手动触发或推送 `python-v*` 标签触发。工作流仅上传构建附件。

发行版核心经过 AST 转换后由 Cython 编译为原生扩展，再由 PyInstaller 收集解释器和依赖。转换删除注释、文档字符串及命令帮助/版本信息，随机重命名可安全改名的内部标识符，并编码字符串及字节常量；关闭签名、源码注释和调试符号。源码、生成的 C 文件和名称映射不进入发行包。`build/` 下的名称映射和扩展副本仅用于开发测试，请勿分发。

这是代码混淆，不是不可逆加密：解码逻辑也在程序内，运行时仍能提取字符串；协议字段、Python/NumPy/系统 API 名称、必要的属性/关键字参数和依赖文件仍可被分析。不能保证“任何字符串、变量名或功能都无法泄露”。第三方许可证随包保留。

可执行文件名为 Linux 的 `python`、Windows 的 `python.exe`，进程映像使用该名称；不同系统管理工具可能显示扩展名或其他元数据。程序的路径、命令行和依赖仍可查看。

发行版标准输出、标准错误及原生音频库诊断均重定向为空，`-h`、`--help`、`--version`、非法参数均静默退出。发行版禁用 `-v` / `--verbose`、`--list-devices` 和交互式 `--config`；仍可用 `--config <JSON路径>` 导入配置，以及使用原有 `--stop`、`--simplex` 等操作选项。无参数运行仍启动后台服务。退出码：0 表示命令完成，1 表示运行失败，2 表示参数错误；后台启动命令返回 0 仅表示已发起启动，不保证音频设备成功打开。默认不生成诊断日志，排障请使用源码版。单工发送建议指定 `--file` 并提供所需反馈参数，以避免进入交互选择。

配置、`in/`、`out/` 和进程锁保存在可执行文件旁，而不是 `_internal/`。这些运行时文件沿用原名称。安装目录需要可写。源码版仍保留原有帮助与诊断功能。

在 Linux x86_64 上验证示例（其他系统/架构请替换目录与可执行文件名）：

```sh
python tools/check_release.py build/linux-x86_64 dist/linux-x86_64/python/python
```

该检查使用编译扩展运行协议、浏览器互通、文件校验、后台锁与 Windows 音频 API 模拟测试，再移动发行目录验证静默命令、退出码与配置路径。Linux 安装 ALSA 时，还用 null 设备验证实际后台启动、`python` 进程名及停止，不访问麦克风或扬声器。音频硬件端到端测试仍需在目标设备执行。

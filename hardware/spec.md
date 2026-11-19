# 桌面半身·硬件设计（无打印机版）

> 状态：方案 + 可跑的协议模拟器已就绪；打印件延后，等有打印机或打印服务再出正式件。
> 原则：先用标准件把「神经」接通，再让打印件只承担不可替代的转接。

## 1. 形态与自由度

第一版只做**桌面半身**：

- 手机当脸：屏幕 + 前摄 + 麦克风/扬声器（不自制屏幕，省掉最难的部分）
- 两个自由度：`pan`（左右，−90°~+90°）、`tilt`（俯仰，−30°~+60°）
- 一个灯：`led`（呼吸/情绪色），不参与运动判据
- 电源：舵机独立 5V，ESP32 单独供电，共地

暂不做：移动底盘、机械臂、触摸皮肤、电池包。这些都要等第一版动作闭环稳定后再加。

## 2. 不需要打印机的最小采购清单

| 件 | 规格 | 数量 | 用途 |
|---|---|---|---|
| 云台支架套件 | SG90/MG90S 通用二自由度 | 1 | 省掉颈部打印件 |
| 舵机 | MG90S 金属齿 | 2 | pan / tilt，塑料齿容易扫齿 |
| 主控 | ESP32-S3 DevKit（带 USB-C） | 1 | 跑 HTTP 服务 + PWM |
| 电源 | 5V/3A 适配器 + DC 分线 | 1 | 舵机独立供电 |
| 降压 | 5V→3.3V 或独立 USB 供电 | 1 | 主控供电，避免舵机拉垮 |
| 手机夹 | 弹簧夹，宽 60–90mm | 1 | 夹住手机 |
| 结构底板 | 亚克力/木板 150×150×5mm | 1 | 配重与走线，可手工开孔 |
| 紧固件 | M2.5/M3 螺丝与螺母 | 若干 | 装配 |

打印件只保留三件，等有打印机再做：手机托架、颈部转接、底板压线盖。

## 3. 接口契约（先定死，再做实物）

沿用主项目已有的 [deviceLinkClient.js](../src/core/deviceLinkClient.js) 协议，不自造一套：

- `GET /v1/capabilities` → `{ actions: [...], serial: { mode, battery, joints: { pan, tilt } } }`
- `POST /v1/actions` `{ "action": "nod" }` → `{ result: { success: true } }`
- `GET /v1/inbox?since=<cursor>` → `{ events: [...], cursor }`（事件字段与 `DeviceLinkClient` 的消费口径一致）
- `POST /v1/reply` → `{ success: true }`

动作名：`nod`、`look_left`、`look_right`、`center`、`set_led`。

约束：

- 动作执行期间 `mode` 必须为 `executing`，结束时回 `idle`；主项目靠这个判断「还在动」而不是「没动」。
- 关节角度必须是数字、单位度；不动就不要写。
- 4xx 表示平台拒绝该指令，不要用 5xx 冒充。
- 局域网监听必须带 token（`Authorization: Bearer`）。

## 4. 机械接口（打印前必须量的数）

打印件参数化前，用卡尺量这些值写进 `hardware/measurements.md`：

- 手机：宽、厚、摄像头模组位置与凸起高度
- 舵机：本体长宽高、输出轴中心到安装孔距离、舵盘直径
- 云台支架：底座孔距、立柱高度
- 底板：螺丝孔位、走线孔直径

公差基线（FDM）：孔 +0.25mm、槽 +0.3mm、热熔铜螺母按 M2.5 外径 −0.1mm。

## 5. 无打印机怎么验证

1. **协议先通**：`node hardware/mock-device/server.js` 起模拟设备（默认 7788），跑 `node hardware/mock-device/selftest.js`，确认 `refresh → observe → enqueue → 运动判据` 全链路。
2. **固件同契约**：ESP32 按第 3 节实现同样的四个接口，主项目不改代码即可接上。
3. **结构用纸板/亚克力试装**：手机夹 + 云台支架先手装，验证重心和视角，不再等打印。
4. **要打印时**：把 STL 交给打印服务，或等打印机到位后按第 4 节的实测值生成参数化模型。

## 6. 接线与固件仿真（Wokwi）

### 6.1 接线表

| 信号 | ESP32-S3 | 对端 | 线色 |
|---|---|---|---|
| pan PWM | GPIO4 | pan 舵机 PWM | 绿 |
| tilt PWM | GPIO5 | tilt 舵机 PWM | 绿 |
| 舵机电源 | **独立 5V/3A 适配器** | 两舵机 V+ | 红 |
| 地 | 公共地（适配器 GND ↔ 开发板 GND） | 两舵机 GND | 黑 |
| 状态灯 | GPIO15 → 220Ω | LED 阳极；阴极接 GND | 黄/黑 |

- 仿真图里舵机 V+ 接 `esp:5V` 只是 Wokwi 占位；实机不要从开发板 5V 引脚取电，两个 MG90S 堵转峰值会拉垮主控。
- 逻辑角度以 0 为居中：`pan -60..60`、`tilt -30..60`，固件内夹紧，不依赖模型侧约束。

### 6.2 仿真工程

- `hardware/sim/wokwi/diagram.json`：ESP32-S3 DevKitC-1 + 双舵机 + 状态灯。
- `hardware/sim/wokwi/main.py`：MicroPython 固件逻辑（PWM 映射、限位、上电回中、空闲 3 秒回中、串口命令）。
- 运行方式：wokwi.com → New Project → ESP32-S3 → **MicroPython 模板**（标签页必须是 `main.py`，不是 `sketch.ino`）→ 粘贴两份文件 → Start Simulation。
- 串口命令：`pan <角度>`、`tilt <角度>`、`nod`、`left`、`right`、`center`、`demo`、`state`、`help`。
- 本地逻辑自检（不需要 Wokwi）：`python hardware/sim/wokwi/selftest.py`。

## 7. 安全

- 舵机限位写进固件（软件限位 + 机械挡块），不依赖模型侧约束。
- 上电回中；断线 3 秒无指令回中。
- 堵转保护：单次动作超过 2 秒或电流异常即停。
- HTTP 只监听可信网段，必须 token；不接受任意 URL 动作。

## 8. 验收

- [ ] 模拟器与客户端闭环通过（motion verdict = `moved`）
- [ ] ESP32 实机实现同一契约，`check_body` 能读到 pan/tilt
- [ ] 说「点头」时实物动作，延迟可测且 < 1s
- [ ] 断网/断电后回中，不出现持续堵转

# Electron 桌面入口

## 本地开发

在仓库根目录运行。需要本机已安装支持 ESM 主进程且内置 Node.js 20 或更高版本的 Electron。以下命令使用本地已安装版本，离线运行。

```sh
npx --offline electron ./electron/main.js
```

根 `package.json` 使用 `"type": "module"`，当前未声明 `main`，也没有根 `index.js`。因此直接指定入口。由维护根配置的一方加入 `"main": "electron/main.js"` 并准备好 Electron 后，可用 `npx electron .`。

没有 Electron 时，可用 `node src/server/index.mjs --port 0` 并在浏览器打开 `http://127.0.0.1:<实际端口>/?mock=0` 测试真实接口。详见 [本地服务说明](../src/server/README.md)。

主进程通过 `fork` 使用内置 Node 启动服务，收到完整的 `READY <port>` 行才打开窗口。等待上限为 15 秒。页面使用同源 HTTP、上下文隔离和沙箱，只允许本地页面请求麦克风。操作系统仍需授予应用麦克风权限。关闭最后一个窗口时退出并停止服务。

## 打包

在独立的发行暂存目录准备应用，保留以下相对路径。

- 暂存目录的 `package.json` 保留项目名称、版本、`"type": "module"` 并设置 `"main": "electron/main.js"`。
- 复制 `electron/main.js`、`electron/preload.js`、`src/server/`、`src/core/` 和 `src/spike/transcribe.mjs`。
- 复制 `renderer/` 的页面、样式和脚本，排除隐藏测试目录与浏览器数据。带上 `product/songs.json`、各曲目的 `sourceSong` 和 `stemDir` 下两条音轨。注意分离轨目录以点开头。排除开发缓存及个人录音。
- 使用预先准备好的 Electron 发行包，将暂存目录作为应用资源目录 `resources/app/`，替换默认示例应用。使用打包工具时可设 `asar: false`，保留真实文件路径及 `RunAsNode` 能力。macOS 发行版还需配置麦克风用途说明与对应权限。
- 运行发行包的可执行文件，验证选曲、麦克风、成品回放和退出。发行模式将缓存放在 `app.getPath('userData')` 下的 `.cache/`，不写入安装目录。

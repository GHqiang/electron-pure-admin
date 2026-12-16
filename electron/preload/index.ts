import { ipcRenderer, contextBridge } from "electron";

// --------- Expose some API to the Renderer process ---------
// 说明：contextIsolation: false 时 contextBridge.exposeInMainWorld 在部分场景不可靠（electron#21437），
// preload 与页面共享同一上下文，直接挂载 window 一定生效；业务代码统一走 window.ipcRenderer。
window.ipcRenderer = {
  on(...args: Parameters<typeof ipcRenderer.on>) {
    const [channel, listener] = args;
    return ipcRenderer.on(channel, (event, ...args) =>
      listener(event, ...args)
    );
  },
  off(...args: Parameters<typeof ipcRenderer.off>) {
    const [channel, ...omit] = args;
    return ipcRenderer.off(channel, ...omit);
  },
  send(...args: Parameters<typeof ipcRenderer.send>) {
    const [channel, ...omit] = args;
    return ipcRenderer.send(channel, ...omit);
  },
  invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
    const [channel, ...omit] = args;
    return ipcRenderer.invoke(channel, ...omit);
  }

  // You can expose other APTs you need here.
  // ...
};

// 兼容旧用法（vite-plugin-electron-renderer 实际未注入 window.electron，这里显式补上）
window.electron = { ipcRenderer: window.ipcRenderer };

// --------- 多实例标识（T0-1）---------
// 渲染层 index.html 会把 window.process 覆盖为 {}，页面内读不到 argv；
// preload 执行时 process 是真实的，从 argv 取主进程 additionalArguments 传入的 --app-type。
declare global {
  interface Window {
    instanceInfo?: { appType: string; deviceId: string; instanceId: string };
  }
}

const pickInstanceArg = (prefix: string) => {
  const hit = process.argv.find(arg => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : "";
};

window.instanceInfo = {
  // 缺省（未带 --app-type 启动）= 默认实例
  appType: pickInstanceArg("--app-type=") || "default",
  // 设备标识（机器级）与实例标识（设备+app_type），由主进程生成并透传
  deviceId: pickInstanceArg("--device-id="),
  instanceId: pickInstanceArg("--instance-id=")
};

// --------- Preload scripts loading ---------
function domReady(
  condition: DocumentReadyState[] = ["complete", "interactive"]
) {
  return new Promise(resolve => {
    if (condition.includes(document.readyState)) {
      resolve(true);
    } else {
      document.addEventListener("readystatechange", () => {
        if (condition.includes(document.readyState)) {
          resolve(true);
        }
      });
    }
  });
}

const safeDOM = {
  append(parent: HTMLElement, child: HTMLElement) {
    if (!Array.from(parent.children).find(e => e === child)) {
      return parent.appendChild(child);
    }
  },
  remove(parent: HTMLElement, child: HTMLElement) {
    if (Array.from(parent.children).find(e => e === child)) {
      return parent.removeChild(child);
    }
  }
};

/**
 * https://tobiasahlin.com/spinkit
 * https://connoratherton.com/loaders
 * https://projects.lukehaas.me/css-loaders
 * https://matejkustec.github.io/SpinThatShit
 */
function useLoading() {
  const className = `loaders-css__square-spin`;
  const styleContent = `
@keyframes square-spin {
  25% { transform: perspective(100px) rotateX(180deg) rotateY(0); }
  50% { transform: perspective(100px) rotateX(180deg) rotateY(180deg); }
  75% { transform: perspective(100px) rotateX(0) rotateY(180deg); }
  100% { transform: perspective(100px) rotateX(0) rotateY(0); }
}
.${className} > div {
  animation-fill-mode: both;
  width: 50px;
  height: 50px;
  background: #fff;
  animation: square-spin 3s 0s cubic-bezier(0.09, 0.57, 0.49, 0.9) infinite;
}
.app-loading-wrap {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #282c34;
  z-index: 9;
}
    `;
  const oStyle = document.createElement("style");
  const oDiv = document.createElement("div");

  oStyle.id = "app-loading-style";
  oStyle.innerHTML = styleContent;
  oDiv.className = "app-loading-wrap";
  oDiv.innerHTML = `<div class="${className}"><div></div></div>`;

  return {
    appendLoading() {
      safeDOM.append(document.head, oStyle);
      safeDOM.append(document.body, oDiv);
    },
    removeLoading() {
      safeDOM.remove(document.head, oStyle);
      safeDOM.remove(document.body, oDiv);
    }
  };
}

// ----------------------------------------------------------------------

const { appendLoading, removeLoading } = useLoading();
domReady().then(appendLoading);
// domReady().then(() => {
//   contextBridge.exposeInMainWorld("ipcRenderer", {
//     on(...args: Parameters<typeof ipcRenderer.on>) {
//       const [channel, listener] = args;
//       return ipcRenderer.on(channel, (event, ...args) =>
//         listener(event, ...args)
//       );
//     },
//     off(...args: Parameters<typeof ipcRenderer.off>) {
//       const [channel, ...omit] = args;
//       return ipcRenderer.off(channel, ...omit);
//     },
//     send(...args: Parameters<typeof ipcRenderer.send>) {
//       const [channel, ...omit] = args;
//       return ipcRenderer.send(channel, ...omit);
//     },
//     invoke(...args: Parameters<typeof ipcRenderer.invoke>) {
//       const [channel, ...omit] = args;
//       return ipcRenderer.invoke(channel, ...omit);
//     }
//   });
// });
window.onmessage = ev => {
  ev.data.payload === "removeLoading" && removeLoading();
};

setTimeout(removeLoading, 4999);

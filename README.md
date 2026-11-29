# 发布与回滚演练台

用一个自有的报价服务演练真实版本切换。把候选版装到备用槽，验证就绪和基本业务后切换请求入口，再以三件商品的报价检验新版本。切换后出现错误时，系统把入口恢复到仍在运行的上一版，再查版本号、HTTP 状态和报价金额。

[打开网页演练](https://fate788.github.io/personal-blog/demos/releaseops/index.html?v=1.0) · [直接选择发布后故障](https://fate788.github.io/personal-blog/demos/releaseops/index.html?v=1.0&scenario=regression) · [博客作品页](https://fate788.github.io/personal-blog/projects/releaseops/index.html)

![发布与回滚演练台实屏](docs/preview.webp)

## 可以复跑的场景

| 场景 | 候选版本 | 可核对的结果 |
| --- | --- | --- |
| 普通发布 | `1.1.0` | 就绪检查、一件报价和切流后的三件报价通过，入口切到候选版。 |
| 发布后异常 | `1.2.0-rc.1` | 就绪与一件报价通过，切换后的三件报价返回 HTTP 503。回退后再次请求三件，核对旧版本和 3,750 分。 |
| 就绪失败 | `1.2.0-rc.2` | 候选版就绪返回 HTTP 503，入口继续指向当前版。 |
| 手动回滚 | 上一次保留的版本 | 先验证备用槽，再切回并查验真实入口。 |

界面显示当前服务版本、备用槽、阶段、检查结果和带时间戳的事件，可以导出 JSON。回退用时的范围从切流后检测到异常至恢复后的业务校验，具体用时取决于测试环境。故障场景会发出真正失败的业务探针，因此不承诺整个切换过程零失败请求。

## 本地运行

需要 Node.js 22 或更新版本，无额外 npm 依赖。

```sh
npm start
```

打开 `http://127.0.0.1:8787/`。普通模式启动独立 Node.js 服务进程；可选容器模式需要已经运行的本地 Linux 容器引擎。

```sh
npm run start:docker
```

两个槽监听本机接口。管理端用于隔离测试，本机实例关闭后会清理它启动的进程或容器。`/live/quote?items=3` 可在当前模式下核对实际对外入口。容器模式构建对应版本的镜像，每个版本的发布编号固定在镜像内。

公开网页与 `npm run build` 生成的离线版运行同一套判定流程，探针结果由浏览器演练数据提供。博客下载的完整运行包也附带 `preview/index.html`，可双击演练。

## 验收

```sh
npm test
npm run verify:docker
npm run build
```

`engine.mjs` 编排就绪、切换、回退和复验。`runtime.mjs` 管理真实服务进程与容器。`server.mjs` 提供控制台和实际报价入口，候选配置由仓库固定声明。设计参考就绪检查的语义和发布回滚的验证步骤。 [Kubernetes 探针](https://kubernetes.io/docs/concepts/workloads/pods/probes/) · [Kubernetes 更新与回滚](https://kubernetes.io/docs/tasks/run-application/update-deployment-rolling/)

本机实测从 `1.1.0` 切到 `1.2.0-rc.1` 后，公开报价返回 503，自动切回后返回 200、`1.1.0` 和 `3750` 分。本次进程和容器运行中，故障确认到恢复复验分别为 3 ms 和 7 ms。可查完整的版本、槽位、检查项和事件。 [进程验收 JSON](docs/verified-process.json) · [容器验收 JSON](docs/verified-docker.json)

# 电脑的两条线路：断一条不影响用

接入的电脑大多没有公网地址，靠自己开一条反向隧道，把 SSH 端口挂到服务器的 `127.0.0.1` 上。这条线有两个常见的断法：

| 现象 | 原因 | 办法 |
|---|---|---|
| 电脑能上网，22 端口每隔几分钟断一次，或干脆连不上 | 有的网络（公司、校园、酒店）只放行网页，会切断 SSH | 第二条线路：把同一个 SSH 包在 443 端口的 WebSocket 里，从外面看就是在访问这个网站 |
| 电脑换了网络，新连接报 `cannot listen to port`，要等一两分钟才恢复 | 服务器还以为旧连接活着，端口没有放出来 | 端口让位：发现旧连接已经没有回应，就结束它，新连接几秒内接上 |

线路没断、电脑却不应答时，两条线路会同时显示「SSH 握手超时」，提醒写的是「电脑没有应答」。这不是网络的问题：是那台电脑自己卡住了，去看它的硬盘、内存和处理器。

两样都是加上去的，原来的线路不动。两条线路同时开着，哪条能应答就走哪条。

> 公司的电脑先问清楚：如果切断 SSH 是公司故意设的规定，不要绕过去。

下面用 `example.com` 代表你的站点，`my-pc` 代表电脑，`tunnel` 代表服务器上专门给隧道用的账号，`23671` 是原来的端口，`23681` 是给第二条线路新选的端口。

## 第二条线路

**1. 网站放行 `/link`。** nginx 照 [deploy/nginx.example.conf](../deploy/nginx.example.conf) 里的 `location = /link` 加一段；Caddy 不用改。服务器的 SSH 不在 22 端口时，设 `AW_SSH_PORT`。

**2. 发一把钥匙。** 在服务器上、MambaBot 的目录里：

```bash
node scripts/link/key.mjs add my-pc      # 只显示这一次；再发一把，旧的就作废
```

这把钥匙只能敲门。门后还是服务器自己的 SSH，能不能登录、能做什么，仍由 SSH 密钥和 `sshd_config` 决定。服务器只存它的哈希。

**3. 服务器允许新端口。** 隧道账号如果用 `PermitListen` 限定了端口，把新端口加进去，检查后重新加载：

```
Match User tunnel
    PermitListen 127.0.0.1:23671 127.0.0.1:23681
```

```bash
sudo sshd -t && sudo systemctl reload sshd
```

密钥那一行（隧道账号的 `authorized_keys`）里写了 `permitlisten` 的，也要再加一个 `permitlisten="127.0.0.1:23681"`。

**4. 电脑上再开一条隧道。** 需要 Node.js 18 或更新版本。把 `scripts/link/ssh-over-https.mjs` 复制过去（就这一个文件），钥匙存成只有自己能读的文件，然后和原来那条一样循环运行，开机自启：

```bash
ssh -N -T -o ExitOnForwardFailure=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ProxyCommand="node /path/to/ssh-over-https.mjs https://example.com /path/to/link.key" \
    -R 127.0.0.1:23681:127.0.0.1:22 tunnel@example.com
```

`ServerAliveInterval` 不能省：连接无声断掉时靠它发现，也让中间的代理知道这条连接还在用。

Windows 用系统自带的 `ssh.exe` 就行。下面这段存成 `C:\ProgramData\mambabot-link\line-https.ps1`：

```powershell
while ($true) {
  & C:\Windows\System32\OpenSSH\ssh.exe -N -T -i C:\ProgramData\mambabot-link\tunnel_key `
    -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 `
    -o "ProxyCommand=C:\PROGRA~1\nodejs\node.exe C:\ProgramData\mambabot-link\ssh-over-https.mjs https://example.com C:\ProgramData\mambabot-link\link.key" `
    -R 127.0.0.1:23681:127.0.0.1:22 tunnel@example.com
  Start-Sleep 10
}
```

再用管理员 PowerShell 登记成开机自启的计划任务：

```powershell
$run = New-ScheduledTaskAction powershell.exe '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\ProgramData\mambabot-link\line-https.ps1'
$set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask MambaBotLineHttps -Action $run -Settings $set -Trigger (New-ScheduledTaskTrigger -AtStartup) -User SYSTEM -RunLevel Highest
Start-ScheduledTask MambaBotLineHttps
```

`ProxyCommand` 里的路径不能有空格，所以 `C:\Program Files` 写成 `C:\PROGRA~1`。手动试的时候用 PowerShell，不要用 Git Bash：在那里 `ssh.exe` 会一直挂着，看起来像连不上。

**5. 服务器上让 SSH 自己挑线路。** 在运行 MambaBot 的账号的 `~/.ssh/config` 里，给这台电脑加两行，端口按优先顺序写：

```
Host my-pc
    HostName 127.0.0.1
    Port 23671
    ProxyCommand /path/to/mambabot/scripts/link/link-path.py 23671 23681
    ProxyUseFdpass yes
```

它同时敲两条线路，谁先应答就把连接交给 `ssh`，然后退出，不在中间转发；前面那条慢不到 1 秒时仍优先用它。需要 Python 3.9 或更新版本。

「设备监控 › 线路」随后会多出「my-pc · 主线路」和「my-pc · 备用线路」，任何一条断了都会提醒，不会等到两条都断才发现。

**撤掉**：删掉 `ProxyCommand` 和 `ProxyUseFdpass` 两行，停掉电脑上的第二条隧道（Windows 是 `Unregister-ScheduledTask MambaBotLineHttps`），再 `node scripts/link/key.mjs remove my-pc`。

## 端口让位

`scripts/link/free-port.py` 盯着 SSH 服务的日志。看到 `cannot listen to port: 23671` 时，先去那个端口问一声：4 秒内有 SSH 的问候，说明旧连接活着，不动它；没有，才结束占着端口的那个 `sshd` 进程。它只管你写明的端口，只碰 `sshd`。

它要用 root 运行，所以放在只有 root 能改的地方：

```bash
sudo install -o root -g root -m 755 scripts/link/free-port.py /usr/local/sbin/mambabot-free-port
sudo cp deploy/free-port.example.service /etc/systemd/system/mambabot-free-port.service   # 改成你的端口
sudo systemctl daemon-reload && sudo systemctl enable --now mambabot-free-port
```

**撤掉**：`sudo systemctl disable --now mambabot-free-port`，再删掉这两个文件。

光靠 `sshd` 自己发现要等 `ClientAliveInterval × ClientAliveCountMax`。没有设过的话默认是 0，也就是一直不检查，建议至少设成 `30` 和 `3`。

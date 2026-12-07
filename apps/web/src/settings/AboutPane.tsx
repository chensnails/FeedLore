/* 设置弹层「关于」面板（原 index.html 内联 DOM + app.js 绑定迁移至此）。
 * 行为与旧实现等价：进入面板拉一次 /api/version，检查更新 POST /api/version/check，
 * 三态结果（upd / ok / err）复用旧 test-result 类名，样式零改动。
 * 检测**只在用户点击时**发生，后台不会自动请求（服务端另有 10 分钟 TTL 缓存）。
 * 「一键更新」（POST /api/update，仅管理员）走部署者自选的更新通道：
 * 未配置 UPDATE_WEBHOOK_URL/TOKEN 时按钮不出现，只显示手动升级命令。 */

import { core } from '@core';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { qk } from '../kernel/query.ts';

const S = () => core; // 核心逻辑单例（@core，v2.0.0 起改为模块引用）

const GH_REPO = 'https://github.com/chensnails/feedlore';

type CheckResult =
  | { kind: 'upd'; latest: string; current: string; releaseUrl: string }
  | { kind: 'ok'; current: string }
  | { kind: 'err'; msg: string };

export function AboutPane() {
  // result: { kind: 'upd', latest, current, releaseUrl } | { kind: 'ok', current } | { kind: 'err', msg }
  const [result, setResult] = useState<CheckResult | null>(null);
  const isAdmin = S().isAdmin ? S().isAdmin() : false;
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false); // 一键更新：已触发，等更新通道拉镜像重启

  // 进入「关于」页拉一次版本号（旧 loadAboutPage 的迁移）；
  // 面板随 tab 切换挂载/卸载，每次进入都会重新拉取，与旧行为一致。
  // V5：走 TanStack Query 缓存/去重；queryFn 仍调 core.apiFetch（可注入 I/O 端口，测试桩照常生效）。
  // refetchOnMount:'always' 保住「每次进入都重拉」的产品语义（默认 stale 缓存会跳过）。
  const versionQuery = useQuery({
    queryKey: qk.version,
    queryFn: async () => {
      const res = await S().apiFetch('/api/version');
      if (!res.ok) throw await S().httpError(res);
      return res.json();
    },
    refetchOnMount: 'always',
    retry: false,
  });
  const version = versionQuery.isError
    ? '读取失败'
    : versionQuery.data
      ? 'v' + (versionQuery.data.version || '—')
      : '读取中…';
  // 是否接入更新通道（部署者填了 UPDATE_WEBHOOK_URL/TOKEN 才有）：随版本数据派生，null=尚未知
  const updateEnabled =
    versionQuery.data?.updateEnabled === undefined ? null : !!versionQuery.data.updateEnabled;
  // 手动升级命令里的版本号：检测到新版就用真实版本，否则留占位
  const cmdVersion = result?.kind === 'upd' ? result.latest : '最新版本';
  // 手动升级命令：带上 --remove-orphans，旧的 watchtower 容器才不会以孤儿身份留在机器上
  const manualCmd = `V2_IMAGE=ghcr.io/chensnails/feedlore:${cmdVersion} docker compose up -d --remove-orphans`;

  const check = async () => {
    setChecking(true);
    setResult(null);
    try {
      const res = await S().apiFetch('/api/version/check', { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!d.ok) throw new Error(S().errText(d, 'HTTP ' + res.status));
      if (d.hasUpdate) {
        setResult({
          kind: 'upd',
          latest: d.latest,
          current: d.current,
          releaseUrl: d.releaseUrl || '',
        });
      } else {
        setResult({ kind: 'ok', current: d.current });
      }
    } catch (err) {
      setResult({ kind: 'err', msg: '检测失败：' + String((err && err.message) || err) });
    } finally {
      setChecking(false);
    }
  };

  /* 一键更新：把请求转发给部署者配置的更新通道（自建更新器 / CI webhook / 独立 Watchtower）。
   * 轮询 /api/version 直至版本号变化；期间请求失败 = 容器正在重启，继续等。 */
  const doUpdate = async () => {
    const ok = await S().confirm({
      title: '立即更新到最新镜像？',
      desc: '将拉取最新镜像并重启容器（约 1~2 分钟），期间页面短暂不可用。',
      confirmText: '立即更新',
    });
    if (!ok) return;
    setUpdating(true);
    try {
      const res = await S().apiFetch('/api/update', { method: 'POST' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || d.ok === false) throw new Error(S().errText(d, 'HTTP ' + res.status));
    } catch (err) {
      setUpdating(false);
      S().toast('更新失败：' + String((err && err.message) || err), false);
      return;
    }
    const from = result && 'current' in result ? result.current : '';
    const started = Date.now();
    const poll = async () => {
      try {
        const res = await S().apiFetch('/api/version');
        const d = await res.json();
        if (d.version && d.version !== from) {
          S().toast('已更新到 v' + d.version + '，正在刷新…');
          setTimeout(() => window.location.reload(), 1200);
          return;
        }
      } catch (_) {
        /* 重启中：连接失败继续等 */
      }
      if (Date.now() - started > 5 * 60 * 1000) {
        setUpdating(false);
        S().toast('更新等待超时（5 分钟），请稍后手动刷新查看版本', false);
        return;
      }
      setTimeout(poll, 3000);
    };
    setTimeout(poll, 3000);
  };

  return (
    <div className="about-body pane-scroll">
      <div className="about-brand">
        <img className="about-logo" src="/favicon.svg" alt="笺川" width="56" height="56" />
        <div className="about-brand-txt">
          <h3 className="about-name">
            笺川 <span className="about-en">FeedLore</span>
          </h3>
          <p className="about-slogan">拾取值得读的 —— 自托管 RSS 阅读器 · 卡片墙</p>
        </div>
      </div>
      <dl className="about-kv">
        <div className="about-kv-row">
          <dt>当前版本</dt>
          <dd id="aboutVersion">{version}</dd>
        </div>
        <div className="about-kv-row">
          <dt>仓库地址</dt>
          <dd>
            <a href={GH_REPO} target="_blank" rel="noopener">
              github.com/chensnails/feedlore
            </a>
          </dd>
        </div>
        <div className="about-kv-row">
          <dt>开源许可</dt>
          <dd>
            <a href={GH_REPO + '/blob/main/LICENSE'} target="_blank" rel="noopener">
              GPL-3.0
            </a>
          </dd>
        </div>
      </dl>
      <div className="about-check">
        <button
          className="btn btn-primary"
          id="aboutCheckBtn"
          type="button"
          disabled={checking || updating}
          onClick={check}
        >
          {checking ? '检测中…' : '检查更新'}
        </button>
      </div>
      {isAdmin && updateEnabled === false && (
        <div className="about-manual">
          <p className="about-manual-tip">
            本部署不含自动更新组件，也没有接入更新通道，因此不显示「一键更新」。升级请在 compose
            文件所在目录手动执行（末尾的 --remove-orphans 用来清掉旧版残留的 watchtower 容器）：
          </p>
          <pre className="about-cmd">{manualCmd}</pre>
        </div>
      )}
      {result && result.kind === 'upd' && (
        <div className="test-result show upd" role="status">
          发现新版本 <b>v{result.latest}</b>（当前 v{result.current}）
          {result.releaseUrl && (
            <>
              {' · '}
              <a href={result.releaseUrl} target="_blank" rel="noopener">
                查看发布
              </a>
            </>
          )}
          {isAdmin && updateEnabled && !updating && (
            <button
              className="btn btn-primary btn-sm ml-3"
              id="aboutUpdateBtn"
              type="button"
              onClick={doUpdate}
            >
              一键更新
            </button>
          )}
        </div>
      )}
      {updating && (
        <div className="test-result show upd" role="status">
          正在更新：拉取镜像并重启容器，页面会自动刷新（期间连接失败属正常现象）…
        </div>
      )}
      {result && result.kind === 'ok' && (
        <div className="test-result show ok" role="status">
          已是最新版本（v{result.current}）
        </div>
      )}
      {result && result.kind === 'err' && (
        <div className="test-result show err" role="alert" aria-live="assertive">
          {result.msg}
        </div>
      )}
      <p className="about-note">
        版本检测只在你点击「检查更新」时向 GitHub 查询最新 Release / Tag（结果缓存 10
        分钟），不会在后台自动请求，也不会自行拉取镜像。
      </p>
    </div>
  );
}

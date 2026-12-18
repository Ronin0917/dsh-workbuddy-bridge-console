/**
 * WorkBuddy 桥接控制台 —— Client 侧（主页面版）
 *
 * 注册为 DSH 主页面（main slot）＋左侧边栏入口（sidebar.panellist），
 * 不再占用「设置」里的一个分区。主页面按功能分成五个页签：
 *   概览 · 账号 · 账单 · 模型 · 设置
 *
 * 数据走插件自己的同源 HTTP 路由 /api/dsh-workbuddy-bridge/*。
 * 颜色全部用宿主主题 token（--dsw-alias-*），亮/暗自动跟随。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workbuddy-bridge-console',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const API = '/api/dsh-workbuddy-bridge'
    const PANEL_ID = 'workbuddy-bridge'

    const TABS = [
      { id: 'overview', label: '概览' },
      { id: 'accounts', label: '账号' },
      { id: 'bill', label: '账单' },
      { id: 'models', label: '模型' },
      { id: 'settings', label: '设置' },
    ]

    const CSS = [
      '.wbb-main{height:100%;overflow-y:auto;padding:26px 32px 56px;box-sizing:border-box;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.55}',
      '.wbb-main *{box-sizing:border-box}',
      '.wbb-inner{max-width:1180px;margin:0 auto;display:flex;flex-direction:column;gap:20px}',
      '.wbb-hero{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding-top:4px}',
      '.wbb-h1{margin:0;font-size:26px;font-weight:700;letter-spacing:.01em}',
      '.wbb-sub{color:var(--dsw-alias-label-secondary);font-size:13px;margin-top:4px}',
      '.wbb-hero-right{display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:flex-end}',
      '.wbb-pill{display:inline-flex;align-items:center;gap:7px;padding:5px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-size:12px;white-space:nowrap}',
      '.wbb-tabbar{display:flex;gap:2px;border-bottom:1px solid var(--dsw-alias-border-l1);overflow-x:auto}',
      '.wbb-tab{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:14px;padding:10px 18px;border-radius:9px 9px 0 0;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px;white-space:nowrap}',
      '.wbb-tab:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1)}',
      '.wbb-tab.on{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}',
      '.wbb-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:12px}',
      '.wbb-kpi{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:14px;padding:15px 18px;display:flex;flex-direction:column;gap:3px}',
      '.wbb-kpi-label{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.wbb-kpi-value{font-size:26px;font-weight:650;font-variant-numeric:tabular-nums;letter-spacing:-.01em;line-height:1.25}',
      '.wbb-kpi-unit{font-size:12px;color:var(--dsw-alias-label-secondary);font-weight:400;margin-left:4px}',
      '.wbb-kpi-hint{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.wbb-card{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:14px;padding:18px 20px;display:flex;flex-direction:column;gap:12px}',
      '.wbb-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
      '.wbb-title{font-size:15px;font-weight:600;margin:0}',
      '.wbb-subtitle{font-size:12px;color:var(--dsw-alias-label-secondary);margin-top:2px}',
      '.wbb-row{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.wbb-muted{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}',
      '.wbb-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}',
      '.wbb-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:middle}',
      '.wbb-dot.on{background:var(--dsw-alias-state-success-primary)}',
      '.wbb-dot.off{background:var(--dsw-alias-state-error-primary)}',
      '.wbb-dot.warn{background:var(--dsw-alias-state-warn-primary)}',
      '.wbb-btn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 13px;font-size:13px;line-height:1.4;flex:none}',
      '.wbb-btn:hover{border-color:var(--dsw-alias-border-l2)}',
      '.wbb-btn:disabled{opacity:.5;cursor:default}',
      '.wbb-btn.primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
      '.wbb-btn.primary:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}',
      '.wbb-btn.danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}',
      '.wbb-switch{position:relative;width:40px;height:22px;border-radius:999px;background:var(--dsw-alias-border-l2);cursor:pointer;border:none;padding:0;flex:none;transition:background .15s ease}',
      '.wbb-switch::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base);box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .15s ease}',
      '.wbb-switch.on{background:var(--dsw-alias-state-success-primary)}',
      '.wbb-switch.on::after{transform:translateX(18px)}',
      '.wbb-acct{display:grid;grid-template-columns:64px 110px 1fr auto;align-items:center;gap:8px;font-size:13px}',
      '.wbb-bulk{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.wbb-bulk-res{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.wbb-bulk-item b{color:var(--dsw-alias-label-primary);font-weight:600}',
      '.wbb-acctwrap{display:flex;flex-direction:column;gap:7px;padding:12px 14px;border-radius:11px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}',
      '.wbb-tpd{display:flex;flex-direction:column;gap:4px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.wbb-tpd-row{display:grid;grid-template-columns:190px 1fr 230px;align-items:center;gap:10px;font-size:12px;line-height:1.6}',
      '.wbb-tpd-name{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}',
      '.wbb-bar{height:7px;border-radius:999px;background:var(--dsw-alias-bg-base);overflow:hidden}',
      '.wbb-bar>i{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-state-success-primary);transition:width .25s ease}',
      '.wbb-bar.warn>i{background:var(--dsw-alias-state-warn-primary)}',
      '.wbb-bar.crit>i{background:var(--dsw-alias-state-error-primary)}',
      '.wbb-tpd-num{text-align:right;color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}',
      '.wbb-tpd-tag{font-size:10px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);margin-left:6px}',
      '.wbb-tpd-tag.measured{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}',
      '.wbb-cal{border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;display:flex;flex-direction:column;gap:8px}',
      '.wbb-cal-list{display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.6}',
      '.wbb-cal-item b{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-weight:500}',
      '.wbb-delbox{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:9px;font-size:12px}',
      '.wbb-delbox .grow{flex:1;min-width:200px;color:var(--dsw-alias-label-primary)}',
      '.wbb-deleted{opacity:.62;font-style:italic}',
      '.wbb-tagdel{display:inline-block;margin-left:6px;font-size:10px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-style:normal}',
      '.wbb-cat{max-height:340px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:4px;display:flex;flex-direction:column;gap:1px}',
      '.wbb-cat-row{display:flex;align-items:center;gap:10px;padding:7px 10px;border-radius:7px;cursor:pointer;font-size:13px}',
      '.wbb-cat-row:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.wbb-cat-row .id{flex:1;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.wbb-cat-row .meta{color:var(--dsw-alias-label-secondary);font-size:12px;flex:none}',
      '.wbb-err{color:var(--dsw-alias-state-error-primary);font-size:13px;word-break:break-all}',
      '.wbb-toast{position:sticky;top:0;z-index:5;font-size:13px;padding:9px 14px;border-radius:10px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);box-shadow:0 2px 8px rgba(0,0,0,.18)}',
      '.wbb-link{display:block;word-break:break-all;font-size:12px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-brand-primary);cursor:pointer;text-align:left}',
      '.wbb-table{width:100%;border-collapse:collapse;font-size:13px}',
      '.wbb-table th{text-align:left;font-weight:500;color:var(--dsw-alias-label-secondary);font-size:12px;padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}',
      '.wbb-table td{padding:9px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-variant-numeric:tabular-nums;vertical-align:middle}',
      '.wbb-table tr:last-child td{border-bottom:none}',
      '.wbb-table .num{text-align:right;white-space:nowrap}',
      '.wbb-table .mid{color:var(--dsw-alias-label-secondary)}',
      '.wbb-share{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;min-width:60px}',
      '.wbb-share>i{display:block;height:100%;background:var(--dsw-alias-brand-primary);border-radius:999px}',
      '.wbb-stack{display:flex;height:10px;border-radius:999px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);min-width:80px}',
      '.wbb-stack>i{display:block;height:100%;min-width:0}',
      '.wbb-bucket{display:grid;grid-template-columns:80px 1fr 120px;align-items:center;gap:12px;font-size:12px}',
      '.wbb-bucket-label{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.wbb-bucket-total{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.wbb-bucketlist{display:flex;flex-direction:column;gap:7px}',
      '.wbb-seg{display:inline-flex;gap:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:3px;background:var(--dsw-alias-bg-layer-2)}',
      '.wbb-seg button{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;padding:5px 12px;border-radius:6px;cursor:pointer}',
      '.wbb-seg button.on{background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.15)}',
      '.wbb-legend{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.wbb-legend span{display:inline-flex;align-items:center;gap:6px}',
      '.wbb-swatch{width:10px;height:10px;border-radius:3px;display:inline-block}',
      '.wbb-chips{display:flex;flex-wrap:wrap;gap:6px}',
      '.wbb-chip{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;padding:3px 9px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}',
      '.wbb-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}',
      '.wbb-divider{height:1px;background:var(--dsw-alias-border-l1);margin:2px 0}',
      '.wbb-tabpane{display:flex;flex-direction:column;gap:18px}',
      // ── 2026-12-18 改版：字号放大、卡片更舒展；账号页改成积分余额卡片 ──
      '.wbb-main{font-size:15px;padding:30px 42px 72px}',
      '.wbb-inner{max-width:1280px;gap:24px}',
      '.wbb-hero{padding-top:6px;gap:20px}',
      '.wbb-h1{font-size:34px;line-height:1.2}',
      '.wbb-sub{font-size:15px;margin-top:6px}',
      '.wbb-pill{font-size:13.5px;padding:7px 14px;gap:8px}',
      '.wbb-tabbar{gap:4px}',
      '.wbb-tab{font-size:16px;padding:13px 24px;border-radius:11px 11px 0 0}',
      '.wbb-tabpane{gap:22px}',
      '.wbb-kpis{grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:16px}',
      '.wbb-kpi{padding:18px 22px;border-radius:16px;gap:4px}',
      '.wbb-kpi-label{font-size:13.5px}',
      '.wbb-kpi-value{font-size:34px}',
      '.wbb-kpi-unit{font-size:13px}',
      '.wbb-kpi-hint{font-size:12.5px}',
      '.wbb-card{padding:24px 28px;border-radius:18px;gap:16px}',
      '.wbb-title{font-size:18px}',
      '.wbb-subtitle{font-size:13.5px;line-height:1.6;margin-top:4px}',
      '.wbb-muted{font-size:13px}',
      '.wbb-btn{font-size:14px;padding:8px 16px;border-radius:10px}',
      '.wbb-toast{font-size:14.5px;padding:11px 16px;border-radius:12px}',
      '.wbb-acct{grid-template-columns:90px 170px 1fr auto;gap:14px;font-size:15px}',
      '.wbb-acct b{font-size:18px}',
      '.wbb-acctwrap{gap:12px;padding:16px 18px;border-radius:14px}',
      '.wbb-tpd{gap:7px;padding-top:12px}',
      '.wbb-tpd-row{grid-template-columns:250px 1fr 300px;gap:14px;font-size:14px;line-height:1.55}',
      '.wbb-tpd-name{font-size:13.5px}',
      '.wbb-bar{height:10px}',
      '.wbb-tpd-num{font-size:13.5px}',
      '.wbb-tpd-tag{font-size:11px;padding:1px 7px;margin-left:8px}',
      '.wbb-cal-list{font-size:13.5px}',
      '.wbb-bulk{font-size:14px;gap:10px}',
      '.wbb-bulk-res{font-size:13.5px;gap:8px 18px}',
      '.wbb-table{font-size:14px}',
      '.wbb-table th{font-size:13px;padding:9px 12px}',
      '.wbb-table td{padding:11px 12px}',
      '.wbb-link{font-size:13.5px;padding:10px 12px}',
      '.wbb-chips{gap:8px}',
      '.wbb-chip{font-size:13px;padding:4px 12px}',
      '.wbb-cat-row{font-size:14px;padding:9px 12px}',
      '.wbb-eyebrow{font-size:12px;font-weight:650;letter-spacing:.14em;color:var(--dsw-alias-label-secondary)}',
      '.wbb-page-title{font-size:28px;font-weight:700;line-height:1.25}',
      '.wbb-pane-lead{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;flex-wrap:wrap}',
      '.wbb-pane-desc{font-size:13.5px;color:var(--dsw-alias-label-secondary);line-height:1.6;margin-top:4px;max-width:760px}',
      '.wbb-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.wbb-textinput{width:120px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 12px;font-size:14px}',
      '.wbb-bulkbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:2px}',
      '.wbb-grow{flex:1;min-width:120px}',
      '.wbb-bal-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(520px,1fr));gap:20px}',
      '.wbb-balcard{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:20px;padding:24px 26px;display:flex;flex-direction:column;gap:18px}',
      '.wbb-balcard.warn{border-color:var(--dsw-alias-state-warn-primary)}',
      '.wbb-balcard.crit{border-color:var(--dsw-alias-state-error-primary)}',
      '.wbb-bal-top{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;flex-wrap:wrap}',
      '.wbb-balcard-id{display:flex;align-items:center;gap:14px;min-width:0}',
      '.wbb-avatar{width:50px;height:50px;border-radius:15px;display:inline-flex;align-items:center;justify-content:center;font-size:23px;font-weight:700;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);flex:none}',
      '.wbb-balcard-name{font-size:22px;font-weight:700;line-height:1.3}',
      '.wbb-balcard-letter{font-size:13px;font-weight:500;color:var(--dsw-alias-label-secondary);margin-left:8px}',
      '.wbb-balcard-meta{font-size:13.5px;color:var(--dsw-alias-label-secondary);margin-top:3px}',
      '.wbb-balcard-actions{display:flex;gap:8px;flex-wrap:wrap}',
      '.wbb-bal-main{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}',
      '.wbb-bal-remain{font-size:46px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.1;letter-spacing:-.01em}',
      '.wbb-bal-of{font-size:16px;color:var(--dsw-alias-label-secondary)}',
      '.wbb-bal-pct{margin-left:auto;font-size:20px;font-weight:650;font-variant-numeric:tabular-nums}',
      '.wbb-bal-track{height:12px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;margin-top:10px}',
      '.wbb-bal-track>i{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-state-success-primary)}',
      '.wbb-balcard.warn .wbb-bal-track>i{background:var(--dsw-alias-state-warn-primary)}',
      '.wbb-balcard.crit .wbb-bal-track>i{background:var(--dsw-alias-state-error-primary)}',
      '.wbb-bal-foot{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:13.5px;color:var(--dsw-alias-label-secondary);margin-top:8px}',
      '.wbb-bal-skel{border:1px dashed var(--dsw-alias-border-l1);border-radius:12px;padding:18px;color:var(--dsw-alias-label-secondary);font-size:14px}',
      '.wbb-ok{color:var(--dsw-alias-state-success-primary)}',
      '.wbb-warnc{color:var(--dsw-alias-state-warn-primary)}',
      '.wbb-bad{color:var(--dsw-alias-state-error-primary)}',
      '.wbb-pkgs{font-size:12.5px;color:var(--dsw-alias-label-secondary);line-height:1.6;border-top:1px dashed var(--dsw-alias-border-l1);padding-top:10px}',
      // 账单页改版：范围选择、日历、环形占比图
      '.wbb-rangebar{display:flex;flex-wrap:wrap;gap:8px}',
      '.wbb-rangebtn{appearance:none;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:8px 18px;font-size:14px;line-height:1.4}',
      '.wbb-rangebtn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}',
      '.wbb-rangebtn.on{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);border-color:var(--dsw-alias-brand-primary);font-weight:650}',
      '.wbb-calcard{gap:14px}',
      '.wbb-cal-head{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.wbb-cal-title{font-size:18px;font-weight:650}',
      '.wbb-cal-hint{font-size:13px;color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '.wbb-cal-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:6px}',
      '.wbb-cal-wd{text-align:center;font-size:12.5px;color:var(--dsw-alias-label-secondary);padding:4px 0}',
      '.wbb-cal-blank{min-height:54px}',
      '.wbb-cal-day{appearance:none;cursor:pointer;position:relative;min-height:54px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;border-radius:10px;border:1px solid transparent;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:14px;padding:2px 4px}',
      '.wbb-cal-day:hover{border-color:var(--dsw-alias-brand-primary)}',
      '.wbb-cal-day.in{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent);border-radius:4px}',
      '.wbb-cal-day.edge{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-weight:700;border-radius:10px}',
      '.wbb-cal-day.today{box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary)}',
      '.wbb-cal-day.future{opacity:.35}',
      '.wbb-cal-num{font-size:15px;font-variant-numeric:tabular-nums;line-height:1.2}',
      '.wbb-cal-val{font-size:10.5px;opacity:.75;font-variant-numeric:tabular-nums}',
      '.wbb-select{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 12px;font-size:14px}',
      '.wbb-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(460px,1fr));gap:20px}',
      '.wbb-chartcard{gap:14px;min-width:0}',
      '.wbb-chartcard:last-child{grid-column:1/-1}',
      '.wbb-chartcard .wbb-card-head{align-items:center}',
      '.wbb-donut{display:flex;align-items:center;gap:24px;flex-wrap:wrap}',
      '.wbb-donut-ring{position:relative;flex:none}',
      '.wbb-donut-ring svg{display:block}',
      '.wbb-donut-arc{transition:stroke-width .15s ease,opacity .15s ease}',
      '.wbb-donut-arc.hot{stroke-width:38px;opacity:1}',
      '.wbb-donut-arc.dim{opacity:.42}',
      '.wbb-donut-leg{padding:4px 8px;margin:0 -8px;border-radius:9px;transition:background .15s ease,opacity .15s ease}',
      '.wbb-donut-leg.hot{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l1)}',
      '.wbb-donut-leg.hot .wbb-donut-leg-name{font-weight:650;color:var(--dsw-alias-label-primary)}',
      '.wbb-donut-leg.hot .wbb-donut-leg-val{font-weight:700}',
      '.wbb-donut-leg.dim{opacity:.5}',
      '.wbb-donut-center{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;pointer-events:none}',
      '.wbb-donut-total{font-size:28px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:-.01em;line-height:1.15}',
      '.wbb-donut-cap{font-size:12.5px;color:var(--dsw-alias-label-secondary);margin-top:2px}',
      '.wbb-donut-legend{display:flex;flex-direction:column;gap:9px;flex:1;min-width:230px}',
      '.wbb-donut-leg{display:grid;grid-template-columns:12px 1fr auto auto;gap:8px;align-items:center;font-size:13.5px;line-height:1.5}',
      '.wbb-donut-leg-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.wbb-donut-leg-pct{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);min-width:54px;text-align:right}',
      '.wbb-donut-leg-val{font-variant-numeric:tabular-nums;min-width:82px;text-align:right;font-weight:600}',
    ].join('\n')

    // 模型在堆叠条里的配色：用主题 token，亮/暗自动跟随
    const MODEL_COLORS = [
      'var(--dsw-alias-brand-primary)',
      'var(--dsw-alias-state-success-primary)',
      'var(--dsw-alias-state-warn-primary)',
      'var(--dsw-alias-state-error-primary)',
      'var(--dsw-alias-state-idle-primary)',
    ]

    function Switch({ checked, onChange, disabled, title }) {
      return h('button', {
        type: 'button', role: 'switch', 'aria-checked': checked ? 'true' : 'false', 'aria-label': title,
        className: 'wbb-switch' + (checked ? ' on' : ''), disabled: !!disabled,
        onClick: () => onChange?.(!checked),
      })
    }

    function fmtDays(d) {
      if (d === null || d === undefined) return '—'
      return d >= 0 ? d + ' 天' : '已过期 ' + Math.abs(d) + ' 天'
    }

    function fmtTok(n) {
      const v = Number(n) || 0
      if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿'
      if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 万'
      return String(Math.round(v))
    }

    function fmtCredit(n) {
      const v = Number(n) || 0
      return v.toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: v >= 100 ? 0 : 2 })
    }

    function fmtHour(h) { return (h < 10 ? '0' : '') + h + ':00' }

    /** 一个账号的每日限额条：每个模型一条，已用 / 上限（滚动 24h，含缓存命中）。 */
    function QuotaBars({ rows }) {
      if (!rows || !rows.length) return null
      return h('div', { className: 'wbb-tpd' },
        rows.map((r) => {
          const pct = Math.max(0, Math.min(100, Number(r.percent) || 0))
          const tone = pct >= 85 || r.blockedUntil ? ' crit' : pct >= 60 ? ' warn' : ''
          const title = `${r.model}：已用 ${r.used} / 上限 ${r.cap} token（${r.percent}%）` + (r.blockedUntil ? `，冷却至 ${r.blockedUntil}` : '')
          const src = r.capSource === 'measured' ? '实测' : r.capSource === 'known' ? '已知' : '估算'
          return h('div', { className: 'wbb-tpd-row', key: r.model, title },
            h('span', { className: 'wbb-tpd-name' }, r.model,
              h('span', { className: 'wbb-tpd-tag' + (r.capSource === 'measured' ? ' measured' : '') }, src)),
            h('div', { className: 'wbb-bar' + tone }, h('i', { style: { width: pct + '%' } })),
            h('span', { className: 'wbb-tpd-num' }, r.blockedUntil ? `用完 · ${r.blockedUntil.slice(11, 16)} 重置` : `${pct}% · ${fmtTok(r.used)} / ${fmtTok(r.cap)}`)
          )
        })
      )
    }

    /** 限额测算结果：撞过 6004 的模型 → 用撞线时的 24h 用量作新上限；没撞过的说明无法测算。 */
    function CalibResult({ calib }) {
      if (!calib) return null
      if (calib.ok === false) return h('div', { className: 'wbb-err' }, '测算失败: ' + (calib.error || ''))
      const measured = calib.measured || []
      const notMeasured = calib.notMeasured || []
      return h('div', { className: 'wbb-cal-list' },
        measured.map((m) => h('div', { key: 'm-' + m.model, className: 'wbb-cal-item' },
          h('b', null, m.model), ' → ', fmtTok(m.cap), ' token/日',
          h('span', { className: 'wbb-muted' }, '（' + m.account + ' 账号 ' + String(m.at || '').replace('T', ' ').slice(0, 16) + ' 撞线时的用量' + (m.hits > 1 ? '，共 ' + m.hits + ' 次记录' : '') + '）')
        )),
        notMeasured.map((id) => h('div', { key: 'n-' + id, className: 'wbb-muted' },
          h('b', { className: 'wbb-mono' }, id), ' 模型暂未达到过限额，无法测算（没记录到 6004 撞线）'
        )),
        calib.updatedAt ? h('div', { className: 'wbb-muted' }, '上次测算：' + String(calib.updatedAt).replace('T', ' ').slice(0, 19) + '（北京时间）') : null
      )
    }

    function Kpi({ label, value, unit, hint }) {
      return h('div', { className: 'wbb-kpi' },
        h('div', { className: 'wbb-kpi-label' }, label),
        h('div', { className: 'wbb-kpi-value' }, String(value), unit ? h('span', { className: 'wbb-kpi-unit' }, unit) : null),
        hint ? h('div', { className: 'wbb-kpi-hint' }, hint) : null
      )
    }

    // ── 账单页（v1.6.x 改版）：时间范围 + 环形占比图 ──────────────────────────
    function dateShift(date, n) {
      const [y, m, d] = String(date).split('-').map(Number)
      return new Date(Date.UTC(y, m - 1, d) + n * 86400000).toISOString().slice(0, 10)
    }
    function fmtBigCredit(n) {
      const v = Number(n) || 0
      if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿'
      if (v >= 1e4) return (v / 1e4).toFixed(2) + ' 万'
      return fmtCredit(v)
    }
    function makeSlices(items, maxSlices = 8) {
      const list = (items || []).filter((x) => Number(x.value) > 0).sort((a, b) => Number(b.value) - Number(a.value))
      if (list.length <= maxSlices) return list
      const top = list.slice(0, maxSlices - 1)
      const rest = list.slice(maxSlices - 1)
      return [...top, { id: '__other', label: '其他（' + rest.length + '）', value: rest.reduce((s, x) => s + Number(x.value), 0), color: 'var(--dsw-alias-state-idle-primary)' }]
    }

    const ACCOUNT_COLORS = [
      'var(--dsw-alias-brand-primary)',
      'var(--dsw-alias-state-success-primary)',
      'var(--dsw-alias-state-warn-primary)',
      'var(--dsw-alias-state-error-primary)',
      'var(--dsw-alias-state-idle-primary)',
      'color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-state-success-primary))',
      'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 55%, var(--dsw-alias-brand-primary))',
      'color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, var(--dsw-alias-state-warn-primary))',
      'color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-state-warn-primary))',
    ]

    /** 纯 SVG 环形占比图（stroke-dasharray 画弧）。悬停弧段或右侧图例行 → 两边对应项一起高亮，其他项变淡。 */
    function Donut({ slices, total, centerLabel = '积分' }) {
      const [hot, setHot] = useState(null)
      const size = 260
      const stroke = 30
      const radius = (size - stroke) / 2 - 10
      const C = 2 * Math.PI * radius
      const list = slices || []
      const sum = Number(total) || list.reduce((s, x) => s + (Number(x.value) || 0), 0)
      let acc = 0
      const arcs = list.map((s) => { const frac = sum > 0 ? Math.max(0, Number(s.value) || 0) / sum : 0; const a = { ...s, frac, start: acc }; acc += frac; return a })
      return h('div', { className: 'wbb-donut' },
        h('div', { className: 'wbb-donut-ring', style: { width: size, height: size } },
          h('svg', { viewBox: '0 0 ' + size + ' ' + size, width: size, height: size, role: 'img', 'aria-label': centerLabel + ' 占比' },
            h('circle', { cx: size / 2, cy: size / 2, r: radius, fill: 'none', stroke: 'var(--dsw-alias-bg-layer-2)', strokeWidth: stroke }),
            arcs.filter((a) => a.frac > 0).map((a) => h('circle', {
              key: a.id, className: 'wbb-donut-arc' + (hot ? (hot === a.id ? ' hot' : ' dim') : ''), cx: size / 2, cy: size / 2, r: radius, fill: 'none', stroke: a.color,
              strokeWidth: stroke, strokeDasharray: Math.max(0.01, a.frac * C - 2) + ' ' + C, strokeDashoffset: -a.start * C,
              transform: 'rotate(-90 ' + (size / 2) + ' ' + (size / 2) + ')',
              onMouseEnter: () => setHot(a.id), onMouseLeave: () => setHot(null),
            }, h('title', null, a.label + ' · ' + fmtCredit(a.value) + ' 积分 · ' + (a.frac * 100).toFixed(1) + '%')))
          ),
          h('div', { className: 'wbb-donut-center' },
            h('div', { className: 'wbb-donut-total' }, fmtBigCredit(sum)),
            h('div', { className: 'wbb-donut-cap' }, centerLabel)
          )
        ),
        h('div', { className: 'wbb-donut-legend' },
          list.length ? list.map((s) => h('div', {
            key: s.id, className: 'wbb-donut-leg' + (hot ? (hot === s.id ? ' hot' : ' dim') : ''),
            onMouseEnter: () => setHot(s.id), onMouseLeave: () => setHot(null),
          },
            h('i', { className: 'wbb-swatch', style: { background: s.color } }),
            h('span', { className: 'wbb-donut-leg-name', title: s.label }, s.label),
            h('span', { className: 'wbb-donut-leg-pct' }, sum > 0 ? ((Number(s.value) || 0) / sum * 100).toFixed(1) + '%' : '0%'),
            h('span', { className: 'wbb-donut-leg-val' }, fmtCredit(s.value))
          )) : h('div', { className: 'wbb-muted' }, '该时间段没有积分记录')
        )
      )
    }

    /** 账单页面：时间范围选择（含自定义日历）+ 三张环形占比图 + 区间明细。 */
    function BillView({ bill, err, onRefresh, busy }) {
      const [range, setRange] = useState('today')
      const [customStart, setCustomStart] = useState(null)
      const [customEnd, setCustomEnd] = useState(null)
      const [calMonth, setCalMonth] = useState('')
      const [acctSel, setAcctSel] = useState('main')

      if (err && !bill) return h('div', { className: 'wbb-card' }, h('div', { className: 'wbb-err' }, '账单读取失败: ' + err))
      if (!bill) return h('div', { className: 'wbb-card wbb-muted' }, '账单计算中…')
      if (bill.ok === false) return h('div', { className: 'wbb-card' }, h('div', { className: 'wbb-err' }, '账单读取失败: ' + (bill.error || '')))

      const RANGES = [['today', '今日'], ['yesterday', '昨日'], ['3d', '近三日'], ['7d', '近七日'], ['30d', '一个月内'], ['all', '总计'], ['custom', '自定义']]
      const today = bill.today || new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
      const models = [...(bill.models || [])].sort((a, b) => (b.total || 0) - (a.total || 0))
      const modelIndex = new Map(models.map((m, i) => [m.id, i]))
      const colorOfModel = (id) => MODEL_COLORS[(modelIndex.has(id) ? modelIndex.get(id) : 0) % MODEL_COLORS.length]
      const accountIds = [...new Set([...(bill.accounts || []).map((a) => a.id), ...((bill.dailyByAccount || []).map((x) => x.account))])].sort()
      const colorOfAccount = (id) => ACCOUNT_COLORS[Math.max(0, accountIds.indexOf(id)) % ACCOUNT_COLORS.length]
      const acctName = (id) => {
        const s = String(id)
        const archived = /^(.*)~deleted~/.exec(s)
        if (archived) return '已删除的账号（原 ' + archived[1].toUpperCase() + '）'
        const row = (bill.accounts || []).find((a) => a.id === s)
        if (row?.deleted) return '已删除的账号（原 ' + s.toUpperCase() + '）'
        return s === 'main' ? '主账号 main' : '账号 ' + s.toUpperCase()
      }

      // ── 时间范围 → [start, end]（都是北京时间的 YYYY-MM-DD）──
      let start = today, end = today
      if (range === 'yesterday') { start = dateShift(today, -1); end = start }
      else if (range === '3d') start = dateShift(today, -2)
      else if (range === '7d') start = dateShift(today, -6)
      else if (range === '30d') start = dateShift(today, -29)
      else if (range === 'all') start = bill.firstDate || today
      else if (range === 'custom') { start = customStart || ''; end = customEnd || start }

      const dailyAll = bill.daily || []
      const rangeDays = start ? dailyAll.filter((d) => d.date >= start && d.date <= end) : []
      let rangeTotal = 0, rangeReq = 0
      const modelTotals = {}
      for (const d of rangeDays) {
        rangeTotal += Number(d.total) || 0
        rangeReq += Number(d.requests) || 0
        for (const [k, v] of Object.entries(d.byModel || {})) modelTotals[k] = (modelTotals[k] || 0) + (Number(v) || 0)
      }
      const acctMap = new Map()
      for (const r of (bill.dailyByAccount || [])) {
        if (!start || r.date < start || r.date > end) continue
        const a = acctMap.get(r.account) || { id: r.account, credit: 0, requests: 0, byModel: {} }
        a.credit += Number(r.total) || 0; a.requests += Number(r.requests) || 0
        for (const [k, v] of Object.entries(r.byModel || {})) a.byModel[k] = (a.byModel[k] || 0) + (Number(v) || 0)
        acctMap.set(r.account, a)
      }
      const acctRanked = [...acctMap.values()].sort((a, b) => b.credit - a.credit)
      const acctSlices = makeSlices(acctRanked.map((a) => ({ id: a.id, label: acctName(a.id), value: a.credit, color: colorOfAccount(a.id) })))
      const modelSlices = makeSlices(Object.entries(modelTotals).map(([id, value]) => ({ id, label: id, value, color: colorOfModel(id) })))
      const acctOptions = accountIds.length ? accountIds : ['main']
      const acctId = acctMap.has(acctSel) ? acctSel : (acctRanked[0]?.id || acctOptions[0] || 'main')
      const selAcct = acctMap.get(acctId)
      const selModelSlices = makeSlices(Object.entries(selAcct?.byModel || {}).map(([id, value]) => ({ id, label: id, value, color: colorOfModel(id) })))
      const spanDays = start && end ? Math.max(1, Math.round((Date.parse(end + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / 86400000) + 1) : 0
      const rangeAvail = range !== 'custom' || !!(customStart && customEnd)
      const rangeTitle = range === 'custom'
        ? (customStart ? (customEnd ? (customStart + ' ～ ' + customEnd) : (customStart + '（请再点结束日期）')) : '自定义：请在日历上先点开始日期，再点结束日期')
        : (RANGES.find((x) => x[0] === range)?.[1] || '') + '（' + start + ' ～ ' + end + (spanDays ? '，共 ' + spanDays + ' 天' : '') + '）'

      // ── 自定义日历 ──
      const month = calMonth || today.slice(0, 7)
      const [yy, mm] = month.split('-').map(Number)
      const lead = (new Date(Date.UTC(yy, mm - 1, 1)).getUTCDay() + 6) % 7
      const dim = new Date(Date.UTC(yy, mm, 0)).getUTCDate()
      const prevMonth = mm === 1 ? (yy - 1) + '-12' : yy + '-' + String(mm - 1).padStart(2, '0')
      const nextMonth = mm === 12 ? (yy + 1) + '-01' : yy + '-' + String(mm + 1).padStart(2, '0')
      const dayTotal = new Map(dailyAll.map((d) => [d.date, Number(d.total) || 0]))
      const pickDate = (date) => {
        if (!customStart || (customStart && customEnd)) { setCustomStart(date); setCustomEnd(null) }
        else if (date < customStart) { setCustomEnd(customStart); setCustomStart(date) }
        else setCustomEnd(date)
      }
      const calCells = []
      for (let i = 0; i < lead; i++) calCells.push(null)
      for (let d = 1; d <= dim; d++) calCells.push(month + '-' + String(d).padStart(2, '0'))
      const calendar = range === 'custom' ? h('div', { className: 'wbb-card wbb-calcard' },
        h('div', { className: 'wbb-cal-head' },
          h('button', { className: 'wbb-btn', onClick: () => setCalMonth(prevMonth), title: '上个月' }, '‹ 上个月'),
          h('div', { className: 'wbb-cal-title' }, yy + ' 年 ' + mm + ' 月'),
          h('button', { className: 'wbb-btn', onClick: () => setCalMonth(nextMonth), disabled: month >= today.slice(0, 7), title: '下个月' }, '下个月 ›')
        ),
        h('div', { className: 'wbb-cal-hint' }, !customStart ? '第一次点击 = 开始日期，第二次点击 = 结束日期' : (!customEnd ? '已选开始日期 ' + customStart + '，再点一个日期作为结束（更早的日期会自动交换）' : '已选 ' + customStart + ' ～ ' + customEnd + '（共 ' + spanDays + ' 天）· 再点任意日期重新选择')),
        h('div', { className: 'wbb-cal-grid' },
          ['一', '二', '三', '四', '五', '六', '日'].map((w) => h('div', { key: 'wd-' + w, className: 'wbb-cal-wd' }, w)),
          calCells.map((d, i) => d ? (() => {
            const isStart = d === customStart, isEnd = d === customEnd
            const inRange = !!(customStart && customEnd && d >= customStart && d <= customEnd)
            const v = dayTotal.get(d) || 0
            return h('button', {
              key: d, type: 'button', className: 'wbb-cal-day' + (inRange ? ' in' : '') + (isStart || isEnd ? ' edge' : '') + (d === today ? ' today' : '') + (d > today ? ' future' : ''),
              onClick: () => pickDate(d), title: d + (v > 0 ? (' · ' + fmtCredit(v) + ' 积分') : ''),
            },
              h('span', { className: 'wbb-cal-num' }, String(Number(d.slice(8)))),
              v > 0 ? h('span', { className: 'wbb-cal-val' }, fmtCredit(v)) : null
            )
          })() : h('div', { key: 'blank-' + i, className: 'wbb-cal-blank' }))
        )
      ) : null

      const shareOf = (v, t) => (t > 0 ? (v / t * 100).toFixed(1) + '%' : '0%')
      const accentModel = (id) => ({ color: colorOfModel(id), background: colorOfModel(id) })

      return h('div', { className: 'wbb-tabpane' },
        err ? h('div', { className: 'wbb-card' }, h('div', { className: 'wbb-err' }, '账单刷新失败: ' + err + '（下面显示的是上次成功的数据）')) : null,
        // ① 时间范围
        h('div', { className: 'wbb-card wbb-billbar' },
          h('div', { className: 'wbb-card-head' },
            h('div', null,
              h('div', { className: 'wbb-title' }, '积分账单 · 时间范围'),
              h('div', { className: 'wbb-subtitle' }, rangeTitle)
            ),
            h('button', { className: 'wbb-btn', onClick: onRefresh, disabled: !!busy, title: '重新读取 usage.jsonl（只读新增的字节）并重算账单' }, busy === 'bill-refresh' ? '刷新中…' : '刷新账单')
          ),
          h('div', { className: 'wbb-rangebar' }, RANGES.map(([id, label]) => h('button', {
            key: id, type: 'button', className: 'wbb-rangebtn' + (range === id ? ' on' : ''), 'aria-pressed': range === id ? 'true' : 'false',
            onClick: () => { setRange(id); if (id === 'custom' && !calMonth) setCalMonth(today.slice(0, 7)) },
          }, label))),
          h('div', { className: 'wbb-muted' }, '全部按北京时间（UTC+8）切日；统计口径是 usage.jsonl 里 credit > 0 的请求。')
        ),
        calendar,
        // ② 区间总览
        h('div', { className: 'wbb-kpis' },
          h(Kpi, { label: range === 'custom' ? '所选区间积分' : (RANGES.find((x) => x[0] === range)?.[1] || '') + '积分', value: fmtCredit(rangeTotal), unit: '积分', hint: rangeAvail ? (start + ' ～ ' + end) : '请先在日历上选择日期' }),
          h(Kpi, { label: '请求数', value: (rangeReq || 0).toLocaleString('en-US'), unit: '次', hint: rangeAvail ? ('共 ' + spanDays + ' 天') : '' }),
          h(Kpi, { label: '日均积分', value: rangeAvail && spanDays ? fmtCredit(rangeTotal / spanDays) : '—', unit: rangeAvail && spanDays ? '积分' : '', hint: rangeAvail && spanDays ? ('按 ' + spanDays + ' 天平均') : '' }),
          h(Kpi, { label: '有消耗的账号', value: acctRanked.length, unit: '个' }),
          h(Kpi, { label: '用到的模型', value: Object.keys(modelTotals).filter((k) => modelTotals[k] > 0).length, unit: '个' })
        ),
        // ③ 三张环形图
        h('div', { className: 'wbb-charts' },
          h('div', { className: 'wbb-card wbb-chartcard' },
            h('div', { className: 'wbb-card-head' },
              h('div', null,
                h('div', { className: 'wbb-eyebrow' }, 'ACCOUNT SHARE'),
                h('div', { className: 'wbb-title' }, '账号积分使用占比'),
                h('div', { className: 'wbb-subtitle' }, '所选时间范围内，每个账号花了多少积分')
              )
            ),
            h(Donut, { slices: acctSlices, total: rangeTotal, centerLabel: '总积分' })
          ),
          h('div', { className: 'wbb-card wbb-chartcard' },
            h('div', { className: 'wbb-card-head' },
              h('div', null,
                h('div', { className: 'wbb-eyebrow' }, 'MODEL SHARE · ALL ACCOUNTS'),
                h('div', { className: 'wbb-title' }, '全部账号 · 各模型使用占比'),
                h('div', { className: 'wbb-subtitle' }, '所选时间范围内，所有账号合起来每个模型花了多少积分')
              )
            ),
            h(Donut, { slices: modelSlices, total: rangeTotal, centerLabel: '总积分' })
          ),
          h('div', { className: 'wbb-card wbb-chartcard' },
            h('div', { className: 'wbb-card-head' },
              h('div', null,
                h('div', { className: 'wbb-eyebrow' }, 'MODEL SHARE · ONE ACCOUNT'),
                h('div', { className: 'wbb-title' }, '单账号 · 各模型使用占比'),
                h('div', { className: 'wbb-subtitle' }, '选一个账号，看它的积分花在了哪些模型上')
              ),
              h('select', { className: 'wbb-select', value: acctId, 'aria-label': '选择账号', onChange: (e) => setAcctSel(e.target.value) },
                acctOptions.map((a) => h('option', { key: a, value: a }, acctName(a))))
            ),
            h(Donut, { slices: selModelSlices, total: selAcct?.credit || 0, centerLabel: acctId === 'main' ? '主账号' : '账号 ' + String(acctId).toUpperCase() })
          )
        ),
        // ④ 区间明细（只显示所选时间段，不再罗列所有时段）
        h('div', { className: 'wbb-grid2' },
          h('div', { className: 'wbb-card' },
            h('div', { className: 'wbb-title' }, '区间明细 · 按账号'),
            rangeDays.length === 0 ? h('div', { className: 'wbb-muted' }, rangeAvail ? '该时间段没有积分消耗记录。' : '请先在日历上选择日期。') :
              h('table', { className: 'wbb-table' },
                h('thead', null, h('tr', null, h('th', null, '账号'), h('th', { className: 'num' }, '积分'), h('th', { className: 'num' }, '请求'), h('th', { className: 'num' }, '占比'))),
                h('tbody', null, acctRanked.map((a) => h('tr', { key: a.id },
                  h('td', null, h('span', { className: 'wbb-swatch', style: { background: colorOfAccount(a.id), marginRight: 8 } }), acctName(a.id)),
                  h('td', { className: 'num' }, fmtCredit(a.credit)),
                  h('td', { className: 'num mid' }, (a.requests || 0).toLocaleString('en-US')),
                  h('td', { className: 'num' }, shareOf(a.credit, rangeTotal))
                )))
              )
          ),
          h('div', { className: 'wbb-card' },
            h('div', { className: 'wbb-title' }, '区间明细 · 按模型'),
            rangeDays.length === 0 ? h('div', { className: 'wbb-muted' }, rangeAvail ? '该时间段没有积分消耗记录。' : '请先在日历上选择日期。') :
              h('table', { className: 'wbb-table' },
                h('thead', null, h('tr', null, h('th', null, '模型'), h('th', { className: 'num' }, '积分'), h('th', { className: 'num' }, '占比'))),
                h('tbody', null, Object.entries(modelTotals).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([id, v]) => h('tr', { key: id },
                  h('td', null, h('span', { className: 'wbb-swatch', style: accentModel(id) }), ' ', h('span', { className: 'wbb-mono' }, id)),
                  h('td', { className: 'num' }, fmtCredit(v)),
                  h('td', { className: 'num' }, shareOf(v, rangeTotal))
                )))
              )
          )
        ),
        h('div', { className: 'wbb-muted' }, '统计口径：usage.jsonl 里 credit > 0 的请求（0 积分的噪声/免费请求不计）。同一请求按它的北京时间分钟归桶，再汇总成日 / 账号 / 模型；顶部「累计」口径不变。')
      )
    }

    function Panel() {
      const [data, setData] = useState(null)
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState('')
      const [msg, setMsg] = useState('')
      const [tab, setTab] = useState('overview')
      const [catalog, setCatalog] = useState(null)
      const [catalogAcct, setCatalogAcct] = useState(null)
      const [picked, setPicked] = useState(null)
      const [login, setLogin] = useState(null) // { state, authUrl, label, pending }
      const [loginLabel, setLoginLabel] = useState('main')
      const [balance, setBalance] = useState({})
      const [bulk, setBulk] = useState(null)
      const [bill, setBill] = useState(null)
      const [billErr, setBillErr] = useState('')
      const [calib, setCalib] = useState(null)
      const [delConfirm, setDelConfirm] = useState('')
      const [modelAcct, setModelAcct] = useState('main')
      const pollRef = useRef(null)
      const balanceAt = useRef(0) // 上次成功查询全部账号余额的时间（自动查询 5 分钟内不重复打）
      const catalogSeq = useRef(0) // 模型目录请求序号：切账号/重新拉取后，旧响应一律丢弃
      const catalogAbort = useRef(null)
      const loginSeq = useRef(0) // 登录代次：取消/重新发起/卸载后，旧轮询的迟到响应和定时器一律失效
      const statusSeq = useRef(0) // /status 请求序号：只允许最新发起的请求覆盖状态
      const billSeq = useRef(0) // /bill 请求序号：只允许最新发起的请求覆盖账单
      const balanceReqSeq = useRef(0) // 余额查询序号：防止较旧的批量/单账号响应覆盖较新的结果
      const balanceLatest = useRef({}) // 每个账号最近一次发起的查询序号
      const bulkViewSeq = useRef(0) // 批量操作展示序号：批量结果只能由最近一次批量操作更新
      const balanceAllSeq = useRef(0) // 余额批量查询序号：旧余额批量响应不得更新余额、节流或提示

      const flash = (text) => { setMsg(text); setTimeout(() => setMsg(''), 4000) }

      const post = useCallback(async (path, body) => {
        const r = await fetch(API + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })
        return await r.json()
      }, [])

      const load = useCallback(async () => {
        const seq = ++statusSeq.current
        try {
          const r = await fetch(API + '/status')
          const j = await r.json()
          if (seq !== statusSeq.current) return { ok: false, stale: true }
          if (!j.ok) throw new Error(j.error || 'status failed')
          setData(j); setErr('')
          return { ok: true }
        } catch (e) {
          if (seq !== statusSeq.current) return { ok: false, stale: true }
          const m = String(e?.message || e); setErr(m); return { ok: false, error: m }
        }
      }, [])

      const loadBill = useCallback(async () => {
        const seq = ++billSeq.current
        try {
          const r = await fetch(API + '/bill')
          const j = await r.json()
          if (seq !== billSeq.current) return { ok: false, stale: true }
          if (!j.ok) throw new Error(j.error || 'bill failed')
          setBill(j); setBillErr('')
          return { ok: true }
        } catch (e) {
          if (seq !== billSeq.current) return { ok: false, stale: true }
          const m = String(e?.message || e); setBillErr(m); return { ok: false, error: m }
        }
      }, [])

      // 首页「刷新」：重新拉 /status（含桥探活+tpd）与 /bill（增量扫 usage），并给可见反馈
      const refreshAll = async () => {
        const r = await act('refresh', async () => {
          const [a, b] = await Promise.all([load(), loadBill()])
          const errors = [
            !a.ok && !a.stale ? '状态：' + a.error : '',
            !b.ok && !b.stale ? '账单：' + b.error : '',
          ].filter(Boolean)
          if (errors.length) throw new Error(errors.join('；'))
          return !a.stale && !b.stale
        })
        if (r) flash('已刷新：状态与账单（' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '）')
      }

      useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t) }, [load])
      useEffect(() => {
        if (tab === 'overview' || tab === 'bill') loadBill()
        const t = setInterval(() => { if (tab === 'bill') loadBill() }, 30000)
        return () => clearInterval(t)
      }, [tab, loadBill])
      useEffect(() => () => {
        // 卸载等同取消：代次加一，在途 /login/poll 的迟到响应不得再碰已卸载组件的状态。
        loginSeq.current++
        if (pollRef.current) clearInterval(pollRef.current.id)
        pollRef.current = null
        // 其他在途 GET / 余额请求同样作废；它们的响应对已卸载页面没有任何意义。
        statusSeq.current++
        billSeq.current++
        balanceReqSeq.current++
        balanceLatest.current = {}
        bulkViewSeq.current++
        balanceAllSeq.current++
      }, [])

      const act = async (what, fn) => {
        setBusy(what)
        try { return await fn() } catch (e) { flash('失败: ' + (e?.message || e)); return null } finally { setBusy('') }
      }

      // ── 登录（设备授权）──
      const startLogin = async () => {
        // 发起新登录的瞬间就作废旧登录：包括旧 /login/start 还在途、旧轮询请求还没返回的情况。
        const gen = ++loginSeq.current
        if (pollRef.current) { clearInterval(pollRef.current.id); pollRef.current = null }
        setLogin(null)
        const r = await act('login-start', () => post('/login/start', { label: loginLabel.trim() || 'main' }))
        if (gen !== loginSeq.current) return
        if (!r?.ok) { flash('发起登录失败: ' + (r?.error || '未知')); return }
        const state = r.state
        const deadline = Date.now() + (Number(r.expiresIn) || 10 * 60_000)
        // 定时器、state 和代次三者都属于这一代登录。只清自己这一代的 timer，只接受同一代的响应。
        const isMine = () => gen === loginSeq.current && pollRef.current?.gen === gen && pollRef.current?.state === state
        const stopMine = () => {
          if (!isMine()) return
          clearInterval(pollRef.current.id)
          pollRef.current = null
        }
        const tick = async () => {
          if (!isMine()) return
          if (Date.now() >= deadline) {
            stopMine()
            setLogin((l) => l && l.state === state ? { ...l, pending: false, error: '授权链接已过期（10 分钟），请点取消后重新发起登录' } : l)
            return
          }
          try {
            const p = await (await fetch(API + '/login/poll?state=' + encodeURIComponent(state))).json()
            // 关键：请求发出后用户可能已取消、重新发起登录或卸载页面；响应回来先验代次，再验 state。
            if (!isMine()) return
            if (!p.ok) return
            if (p.done) {
              stopMine()
              setLogin(null)
              const bits = [`登录成功：${p.label}（${p.nickname || p.userId || ''}）`]
              if (p.modelsAuto) bits.push(`已自动选模型${p.models?.length ? '：' + p.models.join(', ') : ''}`)
              if (p.providerAdded) bits.push(`已自动接入 DSH：${p.providerAdded}`)
              if (p.providerError) bits.push('自动接入 DSH 失败：' + p.providerError)
              if (p.bridge && p.bridge.ok === false) bits.push('桥启动失败：' + (p.bridge.error || '未知'))
              bits.push('重启 DSH 一次后模型选择器里会出现 WorkBuddy 分组')
              flash(bits.join(' · '))
              load()
            } else if (p.error && !p.pending) {
              stopMine()
              setLogin((l) => l && l.state === state ? { ...l, pending: false, error: p.error } : l)
            }
          } catch {}
        }
        setLogin({ state, authUrl: r.authUrl, label: r.label, pending: true, deadline })
        const id = setInterval(tick, 3000)
        pollRef.current = { id, gen, state }
      }

      const cancelLogin = () => {
        loginSeq.current++
        if (pollRef.current) clearInterval(pollRef.current.id)
        pollRef.current = null
        setLogin(null)
      }

      // ── 模型自选（按账号）──
      const acctModels = (label) => (data?.accounts || []).find((a) => a.label === label)?.models
        ?? (label === 'main' ? (data?.models || []).map((m) => m.id) : [])
      const fetchCatalogNow = async (label) => {
        const which = label || modelAcct
        const seq = ++catalogSeq.current
        try { catalogAbort.current?.abort() } catch {}
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null
        catalogAbort.current = ctrl
        setBusy('catalog')
        try {
          const x = await fetch(API + '/catalog?label=' + encodeURIComponent(which), ctrl ? { signal: ctrl.signal } : undefined)
          const r = await x.json()
          // 慢请求回来时账号可能已经切走：序号/账号标签任意一个对不上都丢弃，绝不把 A 的目录写进 B。
          if (seq !== catalogSeq.current) return
          if (!r?.ok) { flash('拉目录失败: ' + (r?.error || '未知')); return }
          if (r.label !== undefined && r.label !== which) { flash('拉取目录返回的账号与请求不一致，已丢弃'); return }
          setCatalog(r.models.filter((m) => m.contextWindow > 0))
          setCatalogAcct(which)
          setPicked(new Set(acctModels(which)))
        } catch (e) {
          if (seq !== catalogSeq.current || e?.name === 'AbortError') return // 已切账号/重新拉取，旧请求的取消不算失败
          flash('拉目录失败: ' + (e?.message || e))
        } finally {
          if (seq === catalogSeq.current) { catalogAbort.current = null; setBusy('') }
        }
      }
      const switchModelAccount = (next) => {
        if (next === modelAcct) return
        catalogSeq.current++ // 让在途目录请求过期
        try { catalogAbort.current?.abort() } catch {}
        catalogAbort.current = null
        setBusy((b) => (b === 'catalog' ? '' : b))
        setModelAcct(next)
        setCatalog(null)
        setCatalogAcct(null)
        setPicked(null)
      }
      const togglePick = (id) => setPicked((s) => { const n = new Set(s || []); n.has(id) ? n.delete(id) : n.add(id); return n })
      const saveModels = async () => {
        const label = modelAcct
        if (!catalog || catalogAcct !== label) { flash('目录还没拉取完成或账号已切换，请重新拉取'); return }
        const models = [...(picked || [])].map((id) => catalog?.find((m) => m.id === id)).filter(Boolean).map((m) => ({
          id: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens, image: m.image, efforts: m.efforts,
        }))
        if (!models.length) { flash('先至少选一个模型'); return }
        const r = await act('models', () => post('/models', { models, labels: [label] }))
        if (r?.ok) { flash(`模型已保存并写入 ${label} 的 DSH 配置（${models.map((m) => m.id).join('、')}）`); await load() } else flash('保存失败: ' + (r?.error || r?.failed?.[0]?.reason || ''))
      }

      // ── 接入 DSH ──
      const setupDsh = async () => {
        const r = await act('setup', () => post('/setup', {}))
        if (r?.ok) { flash('已写入 DSH：' + (r.providerId || 'workbuddy') + ' provider（重启 DSH 后在选择器里看到）'); setData((d) => d ? { ...d, dsh: { ...d.dsh, provider: { available: true, configured: true, providerId: r.providerId, models: r.models, modelCount: r.models?.length } } } : d) }
        else flash('接入失败: ' + (r?.error || '未知'))
      }

      // ── 开关 ──
      const toggleFeature = async (id, value) => {
        const r = await act('features', () => post('/features', { [id]: value }))
        if (r?.ok) { setData((d) => ({ ...d, features: r.features })); flash('已保存（重启桥后生效）') } else flash('保存失败: ' + (r?.error || ''))
      }
      const toggleAutoStart = async (value) => {
        const r = await act('autostart', () => post('/autostart', { enabled: value }))
        if (r?.ok) { setData((d) => ({ ...d, autoStart: r.autoStart })); flash(r.autoStart ? '已开启：打开 DSH 时自动启动桥' : '已关闭：打开 DSH 时不会自动启动桥') }
        else flash('保存失败: ' + (r?.error || ''))
      }

      // ── 桥控制 ──
      const bridgeAct = async (path, okText) => {
        const r = await act(path, () => post('/bridge/' + path, {}))
        if (r?.ok) { flash(okText); await load() } else flash('失败: ' + (r?.error || '未知'))
      }

      // ── 账号操作 ──
      const checkin = async (label) => {
        const r = await act('checkin-' + label, () => post('/account/checkin', { label }))
        flash(r?.ok ? `签到：${r.status}${r.msg ? ' ' + r.msg : ''}` : '签到失败: ' + (r?.error || ''))
      }
      const showBalance = async (label) => {
        const serial = ++balanceReqSeq.current
        balanceLatest.current[label] = serial
        const r = await act('balance-' + label, () => post('/account/balance', { label }))
        if (r?.ok) {
          // 单账号与批量查询可能同时在途：只有这个账号最后一次发起的查询能落盘。
          if (balanceLatest.current[label] === serial) setBalance((b) => ({ ...b, [label]: r.balance }))
        } else flash('余额查询失败: ' + (r?.error || ''))
      }
      // ── 一键：全部账号签到 / 查余额 ──
      const checkinAll = async () => {
        const viewSeq = ++bulkViewSeq.current
        const r = await act('checkin-all', () => post('/accounts/checkin-all', {}))
        if (viewSeq !== bulkViewSeq.current) return
        if (!r?.ok) { flash('一键签到失败: ' + (r?.error || '未知')); return }
        setBulk({ kind: 'checkin', results: r.results, summary: r.summary })
        flash(`一键签到完成：新签 ${r.summary.claimed} · 已签 ${r.summary.already} · 失败 ${r.summary.failed}`)
      }
      const balanceAll = async () => {
        const serial = ++balanceReqSeq.current
        const viewSeq = ++bulkViewSeq.current
        const balanceRunSeq = ++balanceAllSeq.current
        // 批量查询开始时给当前每个账号占一个序号；期间单独查过的账号会拿到更大的序号，旧批量结果不得覆盖它。
        for (const a of (data?.accounts || [])) balanceLatest.current[a.label] = serial
        const r = await act('balance-all', () => post('/accounts/balance-all', {}))
        if (!r) return
        // 批量展示只归最近一次批量操作（签到/查余额都算）；旧响应不能把新结果覆盖回去。
        // 余额写入只归最近一次余额批量请求；删号/卸载会推进序号，使在途旧响应完全失效。
        const latestView = viewSeq === bulkViewSeq.current
        const latestBalanceRun = balanceRunSeq === balanceAllSeq.current
        const results = Array.isArray(r.results) ? r.results : []
        const okRows = results.filter((x) => x.ok)
        if (latestView && latestBalanceRun && results.length) setBulk({ kind: 'balance', results, summary: r.summary || { total: results.length, ok: okRows.length, failed: results.length - okRows.length } })
        if (!r.ok || okRows.length === 0) {
          if (latestView && latestBalanceRun) flash('一键查询余额失败: ' + (r.error || results.find((x) => !x.ok)?.error || '未知'))
          return
        }
        if (!latestBalanceRun) return
        // 必须用函数式 setBalance 合并到渲染之后的最新状态：渲染闭包里的 balance 可能已经过期。
        setBalance((b) => {
          const next = { ...b }
          for (const x of okRows) {
            if (balanceLatest.current[x.label] === serial) next[x.label] = x.balance
          }
          return next
        })
        // 至少一个账号成功才算刷新成功，才写入 5 分钟节流；全部失败不压自动重试。
        balanceAt.current = Date.now()
        const tot = okRows.reduce((s, x) => s + (x.balance?.remain || 0), 0)
        const cap = okRows.reduce((s, x) => s + (x.balance?.size || 0), 0)
        if (latestView) flash(`余额已刷新：${okRows.length}/${results.length} 个账号，合计 ${tot}/${cap}`)
      }
      // 进入「账号」页自动查一次余额（5 分钟内不重复打上游账单接口）；点「刷新余额」可随时强制刷新。
      useEffect(() => {
        if (tab !== 'accounts') return
        const n = data?.accounts?.length || 0
        if (!n) return
        if (Date.now() - balanceAt.current < 5 * 60_000) return
        balanceAll()
      }, [tab, data?.accounts?.length])
      const delAcct = async (label) => {
        const r = await act('del-' + label, () => post('/accounts/delete', { label, confirm: true }))
        if (r?.ok) {
          setDelConfirm('')
          const d = r.dsh || {}
          const ws = Array.isArray(d.warnings) ? d.warnings : []
          let providerNote
          if (d.ok === false) providerNote = 'DSH provider 清理失败' + (d.reason ? '：' + d.reason : '')
          else if (d.removedProvider) providerNote = '该账号的 DSH provider 已移除'
          else if (ws.length) providerNote = 'DSH 同名 provider 已保留（' + ws.join('；') + '）'
          else providerNote = '没有需要移除的 DSH provider'
          if (d.removedProvider && ws.length) providerNote += '；注意：' + ws.join('；')
          flash('已删除账号 ' + label + '：令牌已删除；' + providerNote + '；历史积分统计保留并标为「已删除的账号」')
          setData((d) => d ? { ...d, accounts: (d.accounts || []).filter((a) => a.label !== label) } : d)
          // 清掉该标签的前端余额缓存与批量查询结果，避免删后旧余额继续显示/计入合计。
          setBalance((b) => {
            if (!b || !Object.prototype.hasOwnProperty.call(b, label)) return b
            const next = { ...b }
            delete next[label]
            return next
          })
          delete balanceLatest.current[label] // 让在途的旧查询也失效，不能在删号后把余额写回来
          bulkViewSeq.current++ // 在途批量展示一律失效，不能把删掉的账号重新显示进批量结果
          balanceAllSeq.current++ // 在途余额批量响应不得再写余额、节流或提示
          setBulk(null)
          load(); loadBill()
        } else flash('删除失败: ' + (r?.error || ''))
      }
      const calibrate = async () => {
        const r = await act('calibrate', () => post('/tpd/calibrate', {}))
        if (!r?.ok) { flash('测算失败: ' + (r?.error || '未知')); setCalib(r || { ok: false, error: '未知' }); return }
        setCalib(r)
        flash('测算完成：' + (r.measured?.length || 0) + ' 个模型上限已更新' + ((r.notMeasured?.length || 0) ? ('，' + r.notMeasured.length + ' 个模型未撞过限额') : ''))
        load()
      }
      const refreshBill = async () => {
        const r = await act('bill-refresh', async () => {
          const x = await loadBill()
          if (x.stale) return false
          if (!x.ok) throw new Error(x.error)
          return true
        })
        if (r) flash('账单已刷新')
      }
      const selftest = async () => {
        const model = (data?.models || [])[0]?.id || provider?.models?.[0] || 'deepseek-v4.1-flash'
        const r = await act('selftest', () => post('/selftest', { model }))
        flash(r?.ok ? '链路正常：模型回到「在线」' : ('自测失败: ' + (r?.why || r?.error || ('HTTP ' + (r?.status ?? '?')) || '未知')))
      }

      if (err) return h('div', { className: 'wbb-main' }, h('style', null, CSS), h('div', { className: 'wbb-err' }, '加载失败: ' + err))
      if (!data) return h('div', { className: 'wbb-main' }, h('style', null, CSS), h('div', { className: 'wbb-muted' }, '加载中…'))

      const b = data.bridge
      const provider = data.dsh?.provider
      const mainProviderId = data.providerId || provider?.providerId || 'workbuddy'
      const accts = data.accounts || []
      const hasMain = accts.some((a) => a.label === 'main' && a.exists)
      const tot = bill?.totals
      const minDays = accts.filter((a) => a.exists && typeof a.daysLeft === 'number').reduce((m, a) => Math.min(m, a.daysLeft), Infinity)

      const header = h('div', { className: 'wbb-hero' },
        h('div', null,
          h('h1', { className: 'wbb-h1' }, 'WorkBuddy 桥接'),
          h('div', { className: 'wbb-sub' }, 'WorkBuddy 账号 · 每日限额 · 积分账单 · 模型接入')
        ),
        h('div', { className: 'wbb-hero-right' },
          h('span', { className: 'wbb-pill' },
            h('span', { className: 'wbb-dot ' + (b.running ? 'on' : 'off') }),
            b.running ? ('桥运行中 · 端口 ' + b.port) : '桥未运行'),
          h('button', { className: 'wbb-btn', onClick: refreshAll, disabled: !!busy }, busy === 'refresh' ? '刷新中…' : '刷新'),
          h('button', { className: 'wbb-btn', onClick: selftest, disabled: !!busy }, '自测'),
          h('button', { className: 'wbb-btn primary', onClick: () => bridgeAct(b.running ? 'restart' : 'start', b.running ? '桥已重启' : '桥已启动'), disabled: !!busy || !b.running && !hasMain }, busy?.startsWith('bridge') ? '…' : (b.running ? '重启桥' : '启动桥'))
        )
      )

      const tabbar = h('div', { className: 'wbb-tabbar', role: 'tablist' },
        TABS.map((t) => h('button', {
          key: t.id, role: 'tab', 'aria-selected': tab === t.id ? 'true' : 'false',
          className: 'wbb-tab' + (tab === t.id ? ' on' : ''), onClick: () => setTab(t.id),
        }, t.label))
      )

      // ── 概览页 ──
      const overview = h('div', { className: 'wbb-tabpane' },
        h('div', { className: 'wbb-kpis' },
          h(Kpi, { label: '今日积分', value: tot ? fmtCredit(tot.today) : '—', unit: tot ? '积分' : '', hint: tot ? ('今天 ' + bill.today) : '账单计算中…' }),
          h(Kpi, { label: '近 7 天', value: tot ? fmtCredit(tot.d7) : '—', unit: tot ? '积分' : '' }),
          h(Kpi, { label: '累计积分', value: tot ? fmtCredit(tot.all) : '—', unit: tot ? '积分' : '', hint: tot ? ((tot.requests || 0).toLocaleString('en-US') + ' 次请求') : '' }),
          h(Kpi, { label: '账号', value: accts.length, unit: '个', hint: minDays === Infinity ? '' : ('最近令牌 ' + fmtDays(minDays)) }),
          h(Kpi, { label: '模型', value: (data.models || []).length, unit: '个' })
        ),
        h('div', { className: 'wbb-card' },
          h('div', { className: 'wbb-card-head' },
            h('div', null,
              h('div', { className: 'wbb-title' }, '账号与每日限额'),
              h('div', { className: 'wbb-subtitle' }, '每个账号每个模型的滚动 24 小时 token 用量 / 实测上限')
            ),
            h('button', { className: 'wbb-btn', onClick: () => setTab('accounts') }, '查看全部账号 →')
          ),
          accts.length === 0 ? h('div', { className: 'wbb-muted' }, '还没有账号。去「账号」页登录一个 WorkBuddy 账号。') :
            accts.map((a) => h('div', { className: 'wbb-acctwrap', key: a.label },
              h('div', { className: 'wbb-acct' },
                h('b', null, a.label),
                h('span', null, h('span', { className: 'wbb-dot ' + (!a.exists ? 'off' : (a.daysLeft ?? 99) <= 3 ? 'warn' : 'on') }), a.exists ? fmtDays(a.daysLeft) : '无令牌'),
                h('span', { className: 'wbb-muted', style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, a.usage ? ('24h ' + a.usage.requests + ' 次 · ' + a.usage.credit + ' 积分') : '暂无用量'),
                h('span', null)
              ),
              h(QuotaBars, { rows: a.tpd })
            )),
          h('div', { className: 'wbb-muted' }, '每条限额条是该账号该模型「滚动 24h 已用 token / 上限」（prompt + completion，含缓存命中）。≥60% 变黄，≥85% 或已撞 6004 变红；「用完」代表上游 6004 冷却中。标签：实测＝撞线观测值，已知＝早先实测表，估算＝没证据按 1 亿/天保守估。'),
          h('div', { className: 'wbb-cal' },
            h('div', { className: 'wbb-row' },
              h('div', { style: { flex: 1 } },
                h('div', { className: 'wbb-title' }, '每日限额测算'),
                h('div', { className: 'wbb-muted' }, '每次上游返回 6004 都会记下当时的 24h 用量。点「测算」用这些记录更新上面显示的上限；没撞过线（未达到过限额）的模型会提示无法测算。')
              ),
              h('button', { className: 'wbb-btn primary', onClick: calibrate, disabled: !!busy || !accts.length }, busy === 'calibrate' ? '测算中…' : '测算')
            ),
            h(CalibResult, { calib })
          )
        ),
        h('div', { className: 'wbb-card' },
          h('div', { className: 'wbb-title' }, '当前模型'),
          h('div', { className: 'wbb-chips' }, (data.models || []).map((m) => h('span', { className: 'wbb-chip', key: m.id }, m.id))),
          h('div', { className: 'wbb-muted' }, '去「模型」页拉取上游目录并勾选；去「设置」页配置 DSH 与功能开关。')
        )
      )

      // ── 账号页（积分余额）──
      // 每日限额已经在「概览」页展示，这里不再重复画限额条，改成每个账号一张「积分余额」大卡片。
      const acctLetter = (label) => (label === 'main' ? 'A' : String(label).toUpperCase())
      const balHave = accts.filter((a) => balance[a.label] && Number.isFinite(Number(balance[a.label].remain)))
      const balRemain = balHave.reduce((s, a) => s + Number(balance[a.label].remain || 0), 0)
      const balSize = balHave.reduce((s, a) => s + Number(balance[a.label].size || 0), 0)
      const balPercent = balSize > 0 ? Math.round(balRemain / balSize * 1000) / 10 : null
      const balCard = (a) => {
        const bal = balance[a.label]
        const pct = bal && Number(bal.size) > 0 ? Math.round(Number(bal.remain) / Number(bal.size) * 1000) / 10 : null
        const tone = pct == null ? '' : pct < 10 ? ' crit' : pct < 25 ? ' warn' : ''
        const state = pct == null ? '' : pct < 10 ? '余额告急' : pct < 25 ? '余额偏低' : '余额充足'
        const stateCls = pct == null ? '' : pct < 10 ? 'wbb-bad' : pct < 25 ? 'wbb-warnc' : 'wbb-ok'
        const pk = (bal?.packages || []).filter((p) => Number(p.remain) > 0)
        return h('div', { className: 'wbb-balcard' + tone, key: a.label },
          h('div', { className: 'wbb-bal-top' },
            h('div', { className: 'wbb-balcard-id' },
              h('span', { className: 'wbb-avatar' }, acctLetter(a.label)),
              h('div', { style: { minWidth: 0 } },
                h('div', { className: 'wbb-balcard-name' }, a.label === 'main' ? '主账号' : '账号 ' + a.label,
                  h('span', { className: 'wbb-balcard-letter' }, 'WorkBuddy-' + acctLetter(a.label))),
                h('div', { className: 'wbb-balcard-meta' },
                  (a.nickname ? a.nickname + ' · ' : ''),
                  h('span', { className: 'wbb-dot ' + (!a.exists ? 'off' : (a.daysLeft ?? 99) <= 3 ? 'warn' : 'on') }),
                  a.exists ? ('令牌 ' + fmtDays(a.daysLeft)) : '无令牌',
                  a.usage ? (' · 24h ' + a.usage.requests + ' 次 / ' + a.usage.credit + ' 积分') : '')
              )
            ),
            h('div', { className: 'wbb-balcard-actions' },
              h('button', { className: 'wbb-btn', onClick: () => showBalance(a.label), disabled: !!busy, title: '查询该账号积分余额' }, busy === 'balance-' + a.label ? '查询中…' : '查余额'),
              h('button', { className: 'wbb-btn', onClick: () => checkin(a.label), disabled: !!busy, title: '每日签到' }, busy === 'checkin-' + a.label ? '签到中…' : '签到'),
              a.label !== 'main' ? h('button', { className: 'wbb-btn danger', onClick: () => setDelConfirm(a.label), disabled: !!busy }, '删除') : null
            )
          ),
          bal ? h('div', null,
            h('div', { className: 'wbb-bal-main' },
              h('span', { className: 'wbb-bal-remain' }, fmtCredit(bal.remain)),
              h('span', { className: 'wbb-bal-of' }, '/ ' + fmtCredit(bal.size) + ' 积分'),
              h('span', { className: 'wbb-bal-pct ' + stateCls }, pct == null ? '' : pct + '%')
            ),
            h('div', { className: 'wbb-bal-track' }, h('i', { style: { width: Math.max(0, Math.min(100, pct ?? 0)) + '%' } })),
            h('div', { className: 'wbb-bal-foot' },
              h('span', { className: stateCls }, state + ' · 剩余 ' + fmtCredit(bal.remain) + ' 积分'),
              h('span', null, '总额度 ' + fmtCredit(bal.size) + ' · 含 ' + pk.length + ' 个有余额的积分包')
            ),
            pk.length ? h('div', { className: 'wbb-pkgs' }, '积分包：' + pk.slice(0, 4).map((p) => (p.name || '积分包') + ' ' + fmtCredit(p.remain) + '/' + fmtCredit(p.size)).join(' · ') + (pk.length > 4 ? (' … 另有 ' + (pk.length - 4) + ' 个') : '')) : null
          ) : h('div', { className: 'wbb-bal-skel' }, busy === 'balance-all' ? '正在查询积分余额…' : '尚未查询余额：点卡片上的「查余额」或上方「一键查询余额」。'),
          delConfirm === a.label ? h('div', { className: 'wbb-delbox' },
            h('span', { className: 'grow' }, '确定删除账号 ' + a.label + ' 吗？会同时删除它的令牌、DSH provider workbuddy-' + a.label + ' 配置、子代理允许列表与默认模型指向；历史积分统计保留并标为「已删除的账号」。'),
            h('button', { className: 'wbb-btn', onClick: () => setDelConfirm(''), disabled: !!busy }, '取消'),
            h('button', { className: 'wbb-btn danger', onClick: () => delAcct(a.label), disabled: !!busy }, busy === 'del-' + a.label ? '删除中…' : '确认删除')
          ) : null
        )
      }

      const accountsPane = h('div', { className: 'wbb-tabpane' },
        h('div', { className: 'wbb-pane-lead' },
          h('div', null,
            h('div', { className: 'wbb-eyebrow' }, 'ACCOUNTS'),
            h('div', { className: 'wbb-page-title' }, '积分余额'),
            h('div', { className: 'wbb-pane-desc' }, '每个 WorkBuddy 账号的积分余额、剩余天数和每日签到。每日各模型的滚动 24h token 限额在「概览」页查看。')
          ),
          h('div', { className: 'wbb-toolbar' },
            h('input', {
              type: 'text', className: 'wbb-textinput', value: loginLabel, placeholder: '新账号标签', 'aria-label': '新账号标签',
              onChange: (e) => setLoginLabel(e.target.value), title: '新账号标签（main / b / c …）',
            }),
            h('button', { className: 'wbb-btn primary', onClick: startLogin, disabled: !!busy }, '登录新账号')
          )
        ),
        login ? h('div', { className: 'wbb-card', style: { gap: 8 } },
          h('div', { className: 'wbb-muted' }, `用 无痕窗口 打开链接（${login.label}）：`),
          h('a', { className: 'wbb-link', href: login.authUrl, target: '_blank', rel: 'noreferrer' }, login.authUrl),
          login.pending ? h('div', { className: 'wbb-muted' }, '等待授权…') : null,
          login.error ? h('div', { className: 'wbb-err' }, login.error) : null,
          h('div', null, h('button', { className: 'wbb-btn', onClick: cancelLogin }, '取消'))
        ) : null,
        h('div', { className: 'wbb-kpis' },
          h(Kpi, { label: '积分余额合计', value: balHave.length ? fmtCredit(balRemain) : '—', unit: balHave.length ? '积分' : '', hint: balPercent == null ? (busy === 'balance-all' ? '正在查询…' : '首次进入本页会自动查询') : ('剩余 ' + balPercent + '%（未查到的账号不计入）') }),
          h(Kpi, { label: '总额度', value: balHave.length ? fmtCredit(balSize) : '—', unit: balHave.length ? '积分' : '', hint: balHave.length ? ('已用 ' + fmtCredit(balSize - balRemain) + ' 积分') : '' }),
          h(Kpi, { label: '有余额的账号', value: balHave.length ? balHave.filter((a) => Number(balance[a.label].remain) > 0).length : '—', unit: balHave.length ? '个' : '', hint: accts.length ? ('共 ' + accts.length + ' 个账号') : '' })
        ),
        accts.length === 0 ? h('div', { className: 'wbb-card wbb-muted' }, '还没有账号。点「登录新账号」授权一次就行——登录成功后会自动选好 DeepSeek 模型、写入 DSH provider、启动桥。') : null,
        accts.length ? h('div', { className: 'wbb-card', style: { gap: 12 } },
          h('div', { className: 'wbb-bulkbar' },
            h('span', { className: 'wbb-grow' },
              h('div', { className: 'wbb-title' }, '账号操作'),
              h('div', { className: 'wbb-subtitle' }, '一键签到 / 一键查询余额 对全部 ' + accts.length + ' 个账号依次执行')),
            h('button', { className: 'wbb-btn primary', onClick: checkinAll, disabled: !!busy, title: '所有账号依次签到' }, busy === 'checkin-all' ? '签到中…' : '一键签到'),
            h('button', { className: 'wbb-btn', onClick: balanceAll, disabled: !!busy, title: '重新查询所有账号的积分余额' }, busy === 'balance-all' ? '查询中…' : '一键查询余额')
          ),
          bulk ? h('div', { className: 'wbb-bulk-res' },
            (bulk.results || []).map((x) => h('span', { key: x.label, className: 'wbb-bulk-item' },
              h('b', null, x.label + ' '),
              bulk.kind === 'checkin'
                ? (x.ok ? (x.status === 'claimed' ? '已签' : x.status === 'already' ? '今日已签' : ('失败 ' + (x.msg || x.error || ''))) : ('失败 ' + (x.error || '')))
                : (x.ok ? (x.balance.remain + '/' + x.balance.size + (x.balance.percent == null ? '' : ' · ' + x.balance.percent + '%')) : ('失败 ' + (x.error || '')))
            ))
          ) : null
        ) : null,
        accts.length ? h('div', { className: 'wbb-bal-grid' }, accts.map(balCard)) : null
      )

      // ── 模型页（按账号选择）──
      const acctNames = accts.map((a) => a.label)
      const selectedModels = acctModels(modelAcct)
      const modelsPane = h('div', { className: 'wbb-tabpane' },
        h('div', { className: 'wbb-card' },
          h('div', { className: 'wbb-card-head' },
            h('div', null,
              h('div', { className: 'wbb-title' }, '模型自选'),
              h('div', { className: 'wbb-subtitle' }, '选择要配置的账号，再拉取该账号的上游模型目录（用该账号的令牌），勾选后保存并写入该账号的 DSH provider')
            ),
            h('button', { className: 'wbb-btn', onClick: () => fetchCatalogNow(modelAcct), disabled: !!busy }, busy === 'catalog' ? '拉取中…' : (catalog && catalogAcct === modelAcct ? '重新拉取' : '拉取上游目录'))
          ),
          h('div', { className: 'wbb-row', style: { marginBottom: 10 } },
            h('div', null,
              h('div', { className: 'wbb-muted' }, '配置哪个账号'),
              h('select', {
                value: modelAcct, 'aria-label': '选择模型所属账号',
                onChange: (e) => switchModelAccount(e.target.value),
                style: { marginTop: 4, background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8, padding: '6px 9px', fontSize: 13 },
              }, acctNames.map((l) => h('option', { key: l, value: l }, l === 'main' ? 'main（WorkBuddy-A）' : l)))
            ),
            h('div', { className: 'wbb-chips' }, selectedModels.length
              ? selectedModels.map((id) => h('span', { className: 'wbb-chip', key: id }, id))
              : h('span', { className: 'wbb-muted' }, '该账号还没配模型'))
          ),
          catalog && catalogAcct === modelAcct ? h('div', null,
            h('div', { className: 'wbb-cat' },
              catalog.map((m) => h('label', { className: 'wbb-cat-row', key: m.id },
                h('input', { type: 'checkbox', checked: picked?.has(m.id) ?? false, onChange: () => togglePick(m.id) }),
                h('span', { className: 'id' }, m.id),
                h('span', { className: 'meta' }, (m.contextWindow / 1000) + 'k / ' + (m.maxTokens / 1000) + 'k' + (m.image ? ' · 图' : '')),
                h('span', { className: 'meta' }, m.rate == null ? '' : (m.rate === 0 ? '免费' : 'x' + Number(m.rate).toFixed(2)))
              ))
            ),
            h('div', { className: 'wbb-row', style: { marginTop: 10 } },
              h('div', { className: 'wbb-muted' }, '已选 ' + (picked?.size ?? 0) + ' 个 · 保存 → 写入 ' + modelAcct + ' 的 DSH provider（' + (modelAcct === 'main' ? mainProviderId : 'workbuddy-' + modelAcct) + '）'),
              h('button', { className: 'wbb-btn primary', onClick: saveModels, disabled: !!busy || !picked?.size || catalogAcct !== modelAcct }, busy === 'models' ? '保存中…' : '保存模型')
            )
          ) : null
        )
      )

      // ── 设置页 ──
      const settingsPane = h('div', { className: 'wbb-tabpane' },
        h('div', { className: 'wbb-card' },
          h('div', { className: 'wbb-card-head' },
            h('div', null,
              h('div', { className: 'wbb-title' }, '启动与桥'),
              h('div', { className: 'wbb-subtitle' }, '打开 DSH 时自动把桥拉起来；桥是独立 node 进程，插件负责监控与重启。')
            ),
            h('div', { style: { display: 'flex', gap: 6 } },
              h('button', { className: 'wbb-btn', onClick: refreshAll, disabled: !!busy }, busy === 'refresh' ? '刷新中…' : '刷新'),
              h('button', { className: 'wbb-btn primary', onClick: () => bridgeAct(b.running ? 'restart' : 'start', b.running ? '桥已重启' : '桥已启动'), disabled: !!busy }, busy?.startsWith('bridge') ? '…' : (b.running ? '重启桥' : '启动桥'))
            )
          ),
          h('div', { className: 'wbb-row' },
            h('div', { style: { flex: 1 } },
              h('div', null, '打开 DSH 时自动启动桥'),
              h('div', { className: 'wbb-muted' }, '默认开启。开启后 DSH 启动约 1 秒内拉起桥，并每 60 秒检查一次；登录账号后无需手动点。')
            ),
            h(Switch, { checked: data.autoStart !== false, disabled: busy === 'autostart', onChange: (v) => toggleAutoStart(v), title: '打开 DSH 时自动启动桥' })
          ),
          h('div', { className: 'wbb-muted' }, '当前状态：' + (b.running ? ('桥运行中，端口 ' + b.port) : '桥未运行') + (b.models ? ' · 模型 ' + b.models.join('、') : ''))
        ),

        h('div', { className: 'wbb-card' },
          h('div', { className: 'wbb-card-head' },
            h('div', null,
              h('div', { className: 'wbb-title' }, '接入 DSH'),
              h('div', { className: 'wbb-subtitle' },
                provider?.configured
                  ? ('已配置：provider ' + provider.providerId + '，' + provider.modelCount + ' 个模型' + (provider.baseURL ? (' → ' + provider.baseURL) : ''))
                  : (provider?.available ? '还没写入。点右边按钮，把 ' + mainProviderId + ' provider 自动配进 DSH。' : '这台 DSH 没有 configEditor 服务（无法自动写入）'))
            ),
            h('button', { className: 'wbb-btn primary', onClick: setupDsh, disabled: !!busy || !provider?.available }, busy === 'setup' ? '写入中…' : (provider?.configured ? '更新配置' : '一键接入 DSH'))
          ),
          provider?.configured ? h('div', { className: 'wbb-muted' }, '写入后需要重启 DSH，模型选择器里才会出现 WorkBuddy 分组。') : null
        ),

        h('div', { className: 'wbb-card' },
          h('div', { className: 'wbb-title' }, '功能开关'),
          (data.featureDefs || []).map((f) => h('div', { className: 'wbb-row', key: f.id },
            h('div', { style: { flex: 1 } },
              h('div', null, f.label),
              h('div', { className: 'wbb-muted' }, f.desc)
            ),
            h(Switch, { checked: data.features?.[f.id] !== false, disabled: busy === 'features', onChange: (v) => toggleFeature(f.id, v), title: f.label })
          )),
          h('div', { className: 'wbb-muted' }, '改动写入 features.json；重启桥后生效。关掉「渠道校验改写」或「流式修复」会让 DSH 里的模型报错，除非在排查问题。')
        ),

        h('div', { className: 'wbb-muted' }, '数据目录：' + data.dataDir)
      )

      return h('div', { className: 'wbb-main' },
        h('style', null, CSS),
        h('div', { className: 'wbb-inner' },
          msg ? h('div', { className: 'wbb-toast' }, msg) : null,
          header,
          tabbar,
          tab === 'overview' ? overview : null,
          tab === 'accounts' ? accountsPane : null,
          tab === 'bill' ? h(BillView, { bill, err: billErr, onRefresh: refreshBill, busy }) : null,
          tab === 'models' ? modelsPane : null,
          tab === 'settings' ? settingsPane : null
        )
      )
    }

    function apply(ctx) {
      // 主页面（点击侧边栏图标时中央区域渲染的就是这个）—— key 必须与侧边栏条目的 id 一致
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, Panel))

      // 侧边栏入口图标（token 用量统计之下、记忆大脑之上）
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 22,
        label: () => 'WorkBuddy 桥',
      }, WorkBuddyIcon))
    }

    /** 侧边栏入口图标：一个小桥/双向箭头的线稿图标 */
    function WorkBuddyIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M4 8h12' }),
        h('path', { d: 'M13 5l3 3-3 3' }),
        h('path', { d: 'M20 16H8' }),
        h('path', { d: 'M11 13l-3 3 3 3' })
      )
    }

    exports.name = 'dsh-workbuddy-bridge-console'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})

const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const TaskUseCases = require('../application/task-use-cases');
const MoliTodoMcpServer = require('./mcp-server');

// 请求体大小上限，防止恶意请求撑爆主进程内存
const MAX_BODY_BYTES = 1024 * 1024;

class LocalApiServer {
  constructor({ taskService, listService, notificationService, windowManager }) {
    this.taskService = taskService;
    this.listService = listService;
    this.notificationService = notificationService;
    this.windowManager = windowManager;
    this.taskUseCases = new TaskUseCases({
      taskService,
      listService,
      notificationService,
      onReminder: (task) => this.handleTaskReminder(task)
    });
    this.mcpServer = new MoliTodoMcpServer({ taskUseCases: this.taskUseCases });
    this.server = null;
    this.state = {
      enabled: false,
      running: false,
      host: '127.0.0.1',
      port: 1234,
      baseUrl: 'http://127.0.0.1:1234',
      docsUrl: 'http://127.0.0.1:1234/api/docs',
      openApiUrl: 'http://127.0.0.1:1234/api/openapi.json',
      mcpUrl: 'http://127.0.0.1:1234/mcp',
      token: null,
      lastError: null
    };
  }

  async initialize() {
    await this.applyConfig(this.windowManager.getConfig());
  }

  async applyConfig(config = {}) {
    const apiConfig = this.normalizeConfig(config.apiServer || {});
    const shouldRestart = (
      this.state.host !== apiConfig.host ||
      this.state.port !== apiConfig.port ||
      this.state.enabled !== apiConfig.enabled
    );

    this.state = {
      ...this.state,
      ...apiConfig,
      token: this.ensureApiToken(),
      running: this.isRunning(),
      lastError: shouldRestart ? null : this.state.lastError
    };

    if (!shouldRestart) {
      return this.getState();
    }

    if (!apiConfig.enabled) {
      await this.stop();
      return this.getState();
    }

    await this.restart();
    return this.getState();
  }

  normalizeConfig(apiConfig = {}) {
    // host 强制收敛到本机回环地址：监听非回环接口等于把无差别的任务
    // CRUD 暴露给局域网，不属于受支持的使用方式
    const host = '127.0.0.1';
    const requestedHost = apiConfig.host === 'localhost' ? '127.0.0.1' : (apiConfig.host || '127.0.0.1');
    if (requestedHost !== host) {
      console.warn(`[LocalApiServer] apiServer.host=${requestedHost} 不受支持，已强制使用 ${host}`);
    }
    const parsedPort = Number.parseInt(apiConfig.port, 10);
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 1234;
    const enabled = Boolean(apiConfig.enabled);
    const baseUrl = `http://${host}:${port}`;

    return {
      enabled,
      host,
      port,
      baseUrl,
      docsUrl: `${baseUrl}/api/docs`,
      openApiUrl: `${baseUrl}/api/openapi.json`,
      mcpUrl: `${baseUrl}/mcp`
    };
  }

  /**
   * 确保存在 per-install 访问令牌：首次启用时生成并持久化，
   * 之后所有非公开请求必须携带 Authorization: Bearer <token>。
   */
  ensureApiToken() {
    const store = this.windowManager && this.windowManager.configStore;
    if (!store) {
      // 无持久化存储时退化为进程内随机令牌（仅供嵌入场景使用）
      this._ephemeralToken = this._ephemeralToken || crypto.randomBytes(32).toString('hex');
      return this._ephemeralToken;
    }
    let token = store.get('apiServer.token');
    if (!token || typeof token !== 'string') {
      token = crypto.randomBytes(32).toString('hex');
      store.set('apiServer.token', token);
    }
    return token;
  }

  getState() {
    return {
      ...this.state,
      running: this.isRunning()
    };
  }

  isRunning() {
    return Boolean(this.server && this.server.listening);
  }

  async restart() {
    await this.stop();
    await this.start();
  }

  async start() {
    if (!this.state.enabled) {
      return this.getState();
    }

    this.server = http.createServer((request, response) => {
      this.handleRequest(request, response).catch((error) => {
        console.error('[LocalApiServer] 请求处理失败:', error);
        if (!response.headersSent) {
          this.sendError(response, error.statusCode || 500, error.message || 'Internal server error');
        } else if (!response.writableEnded) {
          response.end();
        }
      });
    });

    this.server.on('error', (error) => {
      console.error('[LocalApiServer] 服务异常:', error);
      this.state.lastError = error.message;
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.state.port, this.state.host, () => {
        this.server.off('error', reject);
        resolve();
      });
    });

    this.state.running = true;
    this.state.lastError = null;
    console.log(`[LocalApiServer] 已启动: ${this.state.baseUrl}`);
    return this.getState();
  }

  async stop() {
    if (!this.server) {
      this.state.running = false;
      return this.getState();
    }

    const currentServer = this.server;
    this.server = null;

    await new Promise((resolve, reject) => {
      currentServer.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    }).catch((error) => {
      console.error('[LocalApiServer] 关闭服务失败:', error);
      this.state.lastError = error.message;
    });

    this.state.running = false;
    return this.getState();
  }

  async dispose() {
    await this.stop();
  }

  async handleRequest(request, response) {
    if (!this.isAllowedHost(request.headers.host)) {
      this.sendError(response, 403, 'Invalid Host header');
      return;
    }

    const url = new URL(request.url, this.state.baseUrl);
    const { pathname, searchParams } = url;

    // CORS 防不住 no-cors fetch / sendBeacon 等简单请求，
    // 状态变更类接口必须校验 Bearer token（公开的只有只读信息端点）
    if (!this.isPublicPath(pathname, request.method) && !this.isAuthorized(request)) {
      this.sendError(response, 401, '需要有效的 Authorization: Bearer <token>');
      return;
    }

    this.setCorsHeaders(response);

    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }

    if (pathname === '/mcp') {
      await this.mcpServer.handleRequest(request, response);
      return;
    }

    if (pathname === '/' || pathname === '/api') {
      this.sendJson(response, 200, {
        name: 'MoliTodo Local API',
        version: '1.0.0',
        baseUrl: this.state.baseUrl,
        docsUrl: this.state.docsUrl,
        openApiUrl: this.state.openApiUrl,
        mcpUrl: this.state.mcpUrl
      });
      return;
    }

    if (request.method === 'GET' && pathname === '/api/health') {
      this.sendJson(response, 200, {
        ok: true,
        server: 'MoliTodo Local API',
        timestamp: new Date().toISOString()
      });
      return;
    }

    if (request.method === 'GET' && pathname === '/api/docs') {
      this.sendJson(response, 200, this.buildDocs());
      return;
    }

    if (request.method === 'GET' && pathname === '/api/openapi.json') {
      this.sendJson(response, 200, this.buildOpenApiSpec());
      return;
    }

    if (request.method === 'GET' && pathname === '/api/lists') {
      this.ensureListService();
      const lists = await this.listService.getAllLists();
      this.sendJson(response, 200, {
        success: true,
        data: lists.map((list) => list.toJSON())
      });
      return;
    }

    if (request.method === 'POST' && pathname === '/api/lists') {
      this.ensureListService();
      const body = await this.readJsonBody(request);
      const list = await this.listService.createList(body.name, body.color, body.icon);
      this.sendJson(response, 201, {
        success: true,
        data: list.toJSON()
      });
      return;
    }

    if (request.method === 'GET' && pathname === '/api/tasks') {
      const tasks = await this.queryTasks(searchParams);
      this.sendJson(response, 200, {
        success: true,
        data: tasks
      });
      return;
    }

    if (request.method === 'POST' && pathname === '/api/tasks') {
      const body = await this.readJsonBody(request);
      const task = await this.taskUseCases.createTask(body);
      this.sendJson(response, 201, {
        success: true,
        data: task
      });
      return;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch) {
      const taskId = decodeURIComponent(taskMatch[1]);

      if (request.method === 'GET') {
        const task = await this.taskUseCases.getTask(taskId);
        this.sendJson(response, 200, { success: true, data: task });
        return;
      }

      if (request.method === 'PATCH') {
        const body = await this.readJsonBody(request);
        const task = await this.taskUseCases.updateTask(taskId, body);
        this.sendJson(response, 200, {
          success: true,
          data: task
        });
        return;
      }

      if (request.method === 'DELETE') {
        const result = await this.taskUseCases.deleteTask(taskId);
        this.sendJson(response, 200, result);
        return;
      }
    }

    const taskActionMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(start|pause|complete)$/);
    if (taskActionMatch && request.method === 'POST') {
      const taskId = decodeURIComponent(taskActionMatch[1]);
      const action = taskActionMatch[2];
      const task = await this.runTaskAction(taskId, action);
      this.sendJson(response, 200, {
        success: true,
        data: task
      });
      return;
    }

    this.sendError(response, 404, 'API route not found');
  }

  async queryTasks(searchParams) {
    const status = searchParams.get('status');
    const listIdValue = searchParams.get('listId');
    const category = searchParams.get('category');
    const query = searchParams.get('query');
    const includeCompleted = searchParams.get('includeCompleted') === 'true';

    return this.taskUseCases.listTasks({
      status,
      listId: this.parseOptionalListId(listIdValue),
      category,
      query,
      includeCompleted
    });
  }

  async runTaskAction(taskId, action) {
    if (action === 'start') {
      return this.taskUseCases.startTask(taskId);
    }

    if (action === 'pause') {
      return this.taskUseCases.stopTask(taskId);
    }

    if (action === 'complete') {
      return this.taskUseCases.completeTask(taskId);
    }

    throw new Error(`不支持的任务动作: ${action}`);
  }

  parseRequiredListId(value) {
    const listId = Number.parseInt(value, 10);
    if (!Number.isInteger(listId) || listId < 0) {
      throw new Error('listId 必须是非负整数');
    }
    return listId;
  }

  parseOptionalListId(value) {
    if (value === null || value === undefined || value === '') {
      return null;
    }
    return this.parseRequiredListId(value);
  }

  /**
   * 无需鉴权的只读信息端点（无副作用，供健康检查与服务发现）
   */
  isPublicPath(pathname, method) {
    return (
      method === 'GET' &&
      (pathname === '/' ||
        pathname === '/api' ||
        pathname === '/api/health' ||
        pathname === '/api/docs' ||
        pathname === '/api/openapi.json')
    );
  }

  isAuthorized(request) {
    const header = request.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    return Boolean(match && match[1] && match[1] === this.state.token);
  }

  async readJsonBody(request) {
    const chunks = [];
    let totalBytes = 0;

    for await (const chunk of request) {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        throw Object.assign(new Error('请求体超过 1MB 上限'), { statusCode: 413 });
      }
      chunks.push(chunk);
    }

    if (chunks.length === 0) {
      return {};
    }

    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new Error('请求体不是合法的 JSON');
    }
  }

  setCorsHeaders(response) {
    response.setHeader('Access-Control-Allow-Origin', this.state.baseUrl);
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id');
    response.setHeader('Access-Control-Expose-Headers', 'MCP-Session-Id');
  }

  isAllowedHost(hostHeader) {
    if (!hostHeader) return false;
    const allowed = new Set([
      `${this.state.host}:${this.state.port}`,
      `127.0.0.1:${this.state.port}`,
      `localhost:${this.state.port}`
    ]);
    return allowed.has(hostHeader.toLowerCase());
  }

  sendJson(response, statusCode, payload) {
    response.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8'
    });
    response.end(JSON.stringify(payload, null, 2));
  }

  sendError(response, statusCode, message) {
    this.sendJson(response, statusCode, {
      success: false,
      error: message
    });
  }

  isNotificationsEnabled() {
    const store = this.windowManager?.configStore;
    if (store && typeof store.get === 'function') {
      try {
        return store.get('showNotifications', true) !== false;
      } catch (error) {
        return true;
      }
    }
    try {
      const config = this.windowManager?.getConfig?.();
      if (config && Object.prototype.hasOwnProperty.call(config, 'showNotifications')) {
        return config.showNotifications !== false;
      }
    } catch (error) {
      // 配置不可读时保持既有默认行为
    }
    return true;
  }

  handleTaskReminder(task) {
    if (!this.isNotificationsEnabled()) {
      return;
    }
    const windows = [
      this.windowManager.floatingWindow,
      this.windowManager.taskManagerWindow,
      this.windowManager.settingsWindow
    ];

    windows.forEach((window) => {
      if (window && !window.isDestroyed()) {
        window.webContents.send('play-notification-sound');
      }
    });

    if (task && task.id) {
      this.windowManager.createFloatingTask(task.id);
    }

    if (this.windowManager.floatingWindow && !this.windowManager.floatingWindow.isDestroyed()) {
      this.windowManager.floatingWindow.webContents.send('task-reminder', task);
    }
  }

  ensureListService() {
    if (!this.listService) {
      throw new Error('当前数据模式不支持清单接口');
    }
  }

  buildDocs() {
    return {
      name: 'MoliTodo Local API',
      baseUrl: this.state.baseUrl,
      docsUrl: this.state.docsUrl,
      openApiUrl: this.state.openApiUrl,
      mcpUrl: this.state.mcpUrl,
      notes: [
        '默认只监听本机 127.0.0.1，可直接给本地 AI、脚本或自动化工具调用。',
        '除健康检查和文档端点外，所有请求需携带 Authorization: Bearer <token>，token 在设置页查看。',
        '所有请求和响应都使用 JSON。',
        '建议先调用 /api/health 和 /api/docs 了解服务状态和接口列表。'
      ],
      endpoints: [
        { method: 'GET', path: '/api/health', description: '检查服务是否在线（无需鉴权）' },
        { method: 'GET', path: '/api/docs', description: '读取接口说明和调用示例（无需鉴权）' },
        { method: 'GET', path: '/api/openapi.json', description: '读取 OpenAPI 规范（无需鉴权）' },
        { method: 'POST', path: '/mcp', description: 'MCP Streamable HTTP 入口（需鉴权）' },
        { method: 'GET', path: '/api/lists', description: '获取所有清单' },
        { method: 'POST', path: '/api/lists', description: '创建清单' },
        { method: 'GET', path: '/api/tasks', description: '查询任务，支持 status、listId、category、query、includeCompleted 参数' },
        { method: 'POST', path: '/api/tasks', description: '创建任务' },
        { method: 'PATCH', path: '/api/tasks/:id', description: '更新任务内容、提醒、清单、备注等字段' },
        { method: 'POST', path: '/api/tasks/:id/start', description: '开始任务' },
        { method: 'POST', path: '/api/tasks/:id/pause', description: '暂停任务' },
        { method: 'POST', path: '/api/tasks/:id/complete', description: '完成任务' },
        { method: 'DELETE', path: '/api/tasks/:id', description: '删除任务' }
      ],
      examples: {
        health: `curl ${this.state.baseUrl}/api/health`,
        listTasks: `curl -H "Authorization: Bearer <token>" ${this.state.baseUrl}/api/tasks?includeCompleted=true`,
        createTask: `curl -X POST ${this.state.baseUrl}/api/tasks -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{"content":"写接口联调说明","listId":0}'`,
        updateTask: `curl -X PATCH ${this.state.baseUrl}/api/tasks/TASK_ID -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{"content":"新的任务标题"}'`,
        completeTask: `curl -X POST -H "Authorization: Bearer <token>" ${this.state.baseUrl}/api/tasks/TASK_ID/complete`
      }
    };
  }

  buildOpenApiSpec() {
    return {
      openapi: '3.1.0',
      info: {
        title: 'MoliTodo Local API',
        version: '1.0.0',
        description: 'MoliTodo 桌面应用开放出来的本地接口。'
      },
      servers: [
        {
          url: this.state.baseUrl
        }
      ],
      paths: {
        '/api/health': {
          get: {
            summary: '检查服务状态'
          }
        },
        '/api/docs': {
          get: {
            summary: '读取接口文档'
          }
        },
        '/api/openapi.json': {
          get: {
            summary: '读取 OpenAPI 规范'
          }
        },
        '/api/lists': {
          get: {
            summary: '获取清单列表'
          },
          post: {
            summary: '创建清单'
          }
        },
        '/api/tasks': {
          get: {
            summary: '查询任务'
          },
          post: {
            summary: '创建任务'
          }
        },
        '/api/tasks/{taskId}': {
          get: {
            summary: '读取单个任务'
          },
          patch: {
            summary: '更新任务'
          },
          delete: {
            summary: '删除任务'
          }
        },
        '/api/tasks/{taskId}/start': {
          post: {
            summary: '开始任务'
          }
        },
        '/api/tasks/{taskId}/pause': {
          post: {
            summary: '暂停任务'
          }
        },
        '/api/tasks/{taskId}/complete': {
          post: {
            summary: '完成任务'
          }
        }
      }
    };
  }
}

module.exports = LocalApiServer;

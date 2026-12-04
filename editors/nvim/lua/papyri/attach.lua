local constants = require('papyri.constants')
local timer = require('papyri.timer')
local paths = require('papyri.paths')
local text = require('papyri.text')
local typst = require('papyri.typst')
local jump = require('papyri.jump')
local viewport = require('papyri.viewport')

--- Attachment lifecycle for external editors: ownership, preview-only
--- overlays, cursor following, heartbeats, buffer events, and jumps.
local Session = {}
Session.__index = Session

local function is_transport_error(message, info)
  return (info and info.code == 'request-too-large')
    or (message and message:find('transport limit', 1, true) ~= nil)
end

local function new_owner()
  local seed = tostring(vim.uv.hrtime()) .. ':' .. tostring(vim.fn.getpid())
  return 'nvim-' .. vim.fn.getpid() .. '-' .. vim.fn.sha256(seed):sub(1, 16)
end

local function reset_attachment(self)
  self.confirmed = nil
  self.update_timer = timer.stop(self.update_timer)
  self.reveal_timer = timer.stop(self.reveal_timer)
  self.attach_timer = timer.stop(self.attach_timer)
  self.heartbeat_timer = timer.stop(self.heartbeat_timer)
  self.scroll_timer = timer.stop(self.scroll_timer)
  self.suppress_reveal_until = 0
  self.suppress_viewport_until = 0
  self.suppress_scroll_sync_until = 0
  self.last_topline = nil
end

local function clear(self)
  reset_attachment(self)
  self.warned_size = false
  self.warned_paths = {}
  self.warned_transport = false
end

--- Create a preview session for one Neovim setup and its control client.
function Session.new(config, client, notify, ensure_connection)
  local self = setmetatable({
    config = config,
    client = client,
    notify = notify,
    ensure_connection = ensure_connection,
    owner = new_owner(),
    -- Document the preview this session wants, and the attempt currently in flight.
    desired = nil,
    opening = nil,
    suppressed = nil,
  }, Session)
  clear(self)
  return self
end

function Session:status()
  local active = self.confirmed and self.confirmed.target
  return {
    attached = active ~= nil,
    pending = self.desired ~= active and self.desired and self.desired.root or nil,
    kind = active and active.kind,
    root = active and active.root,
    path = active and active.path,
    paths = self.confirmed and vim.deepcopy(self.confirmed.paths) or {},
    owner = self.owner,
    follow = self.config.follow,
    scroll = self.config.scroll_sync,
  }
end

function Session:is_ready()
  return self.confirmed ~= nil
    and self.confirmed.target == self.desired
    and self.client.connected
    and not self.opening
end

--- Cancel the desired preview and release ownership on the current connection.
--- Returns whether this session had a preview to stop.
function Session:stop(close_tab, quiet, done)
  local confirmed_root = self.confirmed and self.confirmed.target.root
  local wanted = self.desired
  local opening = self.opening
  local sent_root = opening and opening.sent and opening.target.root
  self.desired = nil
  self.opening = nil
  clear(self)
  self.suppressed = (wanted and wanted.root) or confirmed_root or self.suppressed

  if self.client.connected and (confirmed_root or sent_root) then
    -- The desktop processes requests on this socket in order, including an
    -- attach already sent before the user cancelled it.
    self.client:request('preview.detach', { owner = self.owner }, function(err)
      if err then
        if not quiet then
          self.notify('Papyri detach failed: ' .. err, vim.log.levels.WARN)
        end
      elseif close_tab and self.client.connected then
        local function close(path)
          if
            (self.confirmed and path == self.confirmed.target.root)
            or (self.desired and self.desired.root == path)
          then
            return
          end
          self.client:request('close', { path = path }, function(close_error)
            if close_error and not quiet then
              self.notify('Papyri close failed: ' .. close_error, vim.log.levels.WARN)
            end
          end)
        end
        if confirmed_root then
          close(confirmed_root)
        end
        if sent_root and sent_root ~= confirmed_root then
          close(sent_root)
        end
      end
      if done then
        done()
      end
    end)
  elseif done then
    done()
  end
  return confirmed_root ~= nil or wanted ~= nil
end

function Session:detach(quiet)
  self:stop(false, quiet)
end

local function start_heartbeat(self)
  self.heartbeat_timer = timer.stop(self.heartbeat_timer)
  self.heartbeat_timer = timer.every(constants.HEARTBEAT_MS, function()
    if not self:is_ready() then
      return
    end
    local sync = self.confirmed
    self.client:request('preview.heartbeat', { owner = self.owner }, function(err, _, info)
      if not err or not self:is_ready() or self.confirmed ~= sync then
        return
      end
      local code = info and info.code
      if code == 'attachment-replaced' then
        local root = self.confirmed.target.root
        self.desired = nil
        clear(self)
        self.suppressed = root
        self.notify('Another editor took over the Papyri preview.', vim.log.levels.INFO)
      elseif
        code == 'attachment-expired'
        or (not code and err:find('No matching preview attachment', 1, true))
      then
        self:restore()
      end
    end)
  end)
end

local function handle_takeover(self, callback)
  if self.config.takeover == 'always' then
    callback(true)
    return
  end
  if self.config.takeover == 'never' then
    self.notify('Papyri is attached to another editor.', vim.log.levels.WARN)
    callback(false)
    return
  end
  vim.ui.select({ 'Take over', 'Cancel' }, {
    prompt = 'Papyri: the preview is attached to another editor',
  }, function(choice)
    callback(choice == 'Take over')
  end)
end

function Session:warn_oversized(path, stale)
  if self.warned_paths[path] then
    return
  end
  self.warned_paths[path] = true
  local message = 'Typst source is larger than the preview limit; '
  if stale then
    message = message .. 'Papyri keeps the last preview text: '
  else
    message = message .. 'Papyri will use the saved file: '
  end
  self.notify(message .. text.display(path), vim.log.levels.WARN)
end

function Session:warn_transport()
  if self.warned_transport then
    return
  end
  self.warned_transport = true
  self.notify(
    "This change is too large for Papyri's control transport; "
      .. 'the preview may not show the latest unsaved text.',
    vim.log.levels.WARN
  )
end

function Session:ensure_typst_path(bufnr)
  local path = text.path(bufnr)
  if not self.confirmed then
    return nil
  end
  local known = path ~= nil and vim.tbl_contains(self.confirmed.paths, path)
  local current = typst.ensure_path(self.confirmed, bufnr, constants.MAX_TYPST_PATHS, function()
    self.notify(
      'Papyri tracks at most ' .. constants.MAX_TYPST_PATHS .. ' Typst files per project.',
      vim.log.levels.WARN
    )
  end)
  if current and not known then
    self.confirmed.unregistered[current] = true
    self:schedule_update()
  end
  return current
end

--- Choose the desired preview. A newer choice replaces the queued target,
--- including its command options, while a sent attach finishes on the socket.
function Session:attach(bufnr, options)
  options = options or {}
  bufnr = bufnr or vim.api.nvim_get_current_buf()
  local path, project_root = paths.attachable_path(bufnr, self.config)
  if not path then
    if not options.quiet then
      self.notify('This buffer is not an attachable document.', vim.log.levels.WARN)
    end
    return
  end
  local kind = vim.bo[bufnr].filetype == 'typst' and 'typst' or 'markdown'
  local root = path
  if kind == 'typst' then
    local main = options.root or paths.typst_root(bufnr, self.config) or path
    if paths.inside(project_root, main) then
      root = main
    end
  end
  self.desired = {
    buf = bufnr,
    path = path,
    root = root,
    kind = kind,
    options = options,
  }
  if self.opening and not self.opening.sent then
    self.opening = nil
  end
  self:open_desired()
end

local function matches(remote, owner, target)
  return type(remote) == 'table'
    and remote.active
    and remote.owner == owner
    and remote.root == target.root
    and remote.kind == target.kind
    and type(remote.paths) == 'table'
end

--- Whether `left` and `right` name the same document in the same preview root.
local function is_same_document(left, right)
  return left.root == right.root
    and left.kind == right.kind
    and left.buf == right.buf
    and left.path == right.path
end

--- Attach the desired document, reusing the confirmed preview when possible.
function Session:open_desired()
  local target = self.desired
  if not target or self.opening then
    return
  end

  local options = target.options
  local confirmed = self.confirmed
  local reuses_confirmed = confirmed ~= nil
    and is_same_document(confirmed.target, target)
    and (confirmed.target == target or not options.force)
  if reuses_confirmed then
    confirmed.target = target
    if options.reveal then
      self:reveal(true)
    end
    return
  end

  local attempt = { target = target, options = options, sent = false }
  self.opening = attempt
  -- Restores and automatic attaches may reach a running Papyri but never launch one.
  local allow_launch = not options.restore and options.automatic ~= true
  self.ensure_connection(function(err)
    self:start_attach(attempt, err)
  end, target.path, allow_launch)
end

--- Continue an attempt once its connection attempt has finished.
function Session:start_attach(attempt, connect_error)
  if self.opening ~= attempt then
    return
  end
  local target = attempt.target
  if connect_error then
    if not attempt.options.quiet then
      self.notify('Papyri is unavailable: ' .. connect_error, vim.log.levels.ERROR)
    end
    self.opening = nil
    target.options = {
      quiet = true,
      restore = true,
      automatic = attempt.options.automatic,
    }
    if not self.client.closed then
      self.client:schedule_reconnect()
    end
    return
  end
  if not vim.api.nvim_buf_is_loaded(target.buf) then
    self:reject_attempt(attempt)
    return
  end
  attempt.attached_paths, attempt.documents = self:snapshot(target)
  self:send_attach(attempt, attempt.options.takeover == true)
end

--- Leave the current attempt, then continue with a newer desired target if one arrived.
function Session:finish_attempt(attempt)
  self.opening = nil
  if self:is_ready() then
    self:schedule_update()
  elseif self.desired ~= attempt.target then
    self:open_desired()
  end
end

function Session:reject_attempt(attempt)
  if self.desired == attempt.target then
    self.desired = self.confirmed and self.confirmed.target
  end
  self:finish_attempt(attempt)
end

function Session:confirm_attempt(attempt, remote)
  local target = attempt.target
  local options = attempt.options
  reset_attachment(self)
  self.confirmed = {
    target = target,
    revision = remote.revision or 0,
    paths = vim.deepcopy(remote.paths),
    sent = {},
    unregistered = {},
  }
  for _, document in ipairs(attempt.documents) do
    self.confirmed.sent[document.path] = document.text
  end
  self.suppressed = nil
  if self.desired == target and not options.quiet then
    self.notify('Attached ' .. text.display(target.root) .. ' to Papyri.')
  end
  start_heartbeat(self)
  self:finish_attempt(attempt)
  if self.desired == target then
    self:reveal(options.reveal == true)
  end
end

--- Ask for the daemon's state after an ambiguous attach reply, so ownership is not guessed.
function Session:reconcile_attempt(attempt)
  local target = attempt.target
  -- Keep edits paused until an ordered state query identifies the document.
  self.client:request('state', {}, function(state_error, state)
    if self.opening ~= attempt then
      return
    end
    local observed = type(state) == 'table' and state.attachment
    if matches(observed, self.owner, target) then
      self:confirm_attempt(attempt, observed)
      return
    end
    self.notify(
      state_error or 'Papyri could not confirm the requested preview.',
      vim.log.levels.WARN
    )
    if type(observed) ~= 'table' then
      -- The desktop might still hold either lease. Release our owner before
      -- processing a newer selection on this socket.
      local queued = self.desired ~= target and self.desired or nil
      self:stop(false, true)
      self.desired = queued
      self:open_desired()
      return
    end
    if self.confirmed and matches(observed, self.owner, self.confirmed.target) then
      self:merge_state(observed)
    else
      clear(self)
    end
    self:reject_attempt(attempt)
  end)
end

--- Send `preview.attach` for an attempt and settle it from the reply.
function Session:send_attach(attempt, takeover)
  local target = attempt.target
  local options = attempt.options
  attempt.sent = true
  local params = {
    owner = self.owner,
    kind = target.kind,
    path = target.root,
    paths = attempt.attached_paths,
    takeover = takeover,
    documents = #attempt.documents > 0 and attempt.documents or nil,
  }
  self.client:request('preview.attach', params, function(request_error, result, info)
    if self.opening ~= attempt then
      return
    end
    local remote = type(result) == 'table' and result.attachment
    if not request_error and matches(remote, self.owner, target) then
      self:confirm_attempt(attempt, remote)
      return
    end
    if (info and info.code == 'timeout') or not request_error then
      self:reconcile_attempt(attempt)
      return
    end
    attempt.sent = false
    if self.desired ~= target then
      self:finish_attempt(attempt)
      return
    end
    if is_transport_error(request_error, info) and #attempt.documents > 0 then
      attempt.documents = {}
      self:warn_transport()
      self:send_attach(attempt, takeover)
      return
    end
    local owned_elsewhere = (info and info.code == 'attachment-replaced')
      or (request_error and request_error:find('attached to', 1, true))
    if owned_elsewhere then
      clear(self)
    end
    if owned_elsewhere and not takeover and not options.restore then
      handle_takeover(self, function(accepted)
        if self.opening ~= attempt then
          return
        end
        if accepted and self.client.connected then
          attempt.attached_paths, attempt.documents = self:snapshot(target)
          self:send_attach(attempt, true)
        else
          self:reject_attempt(attempt)
        end
      end)
      return
    end
    if not (options.restore and owned_elsewhere) then
      self.notify('Papyri attach failed: ' .. request_error, vim.log.levels.ERROR)
    end
    self:reject_attempt(attempt)
  end)
end

function Session:snapshot(target)
  if target.kind == 'typst' then
    local sources = typst.collect_paths(target.root, target.path, constants.MAX_TYPST_PATHS)
    return sources,
      typst.documents(sources, self.config.max_bytes, function(path)
        self:warn_oversized(path)
      end)
  end
  local body, size = text.buffer(target.buf)
  if size <= self.config.max_bytes then
    return { target.path }, { { path = target.path, text = body } }
  end
  self:warn_markdown_size()
  return { target.path }, {}
end

function Session:warn_markdown_size()
  if self.warned_size then
    return
  end
  self.warned_size = true
  self.notify(
    'This buffer is larger than the preview limit; Papyri will show the saved file.',
    vim.log.levels.WARN
  )
end

local function changed_documents(self, sent)
  if self.confirmed.target.kind == 'markdown' then
    local body, size = text.buffer(self.confirmed.target.buf)
    if size > self.config.max_bytes then
      self:warn_markdown_size()
      -- An empty Markdown update removes the previous overlay.
      return sent[self.confirmed.target.path] and {} or nil
    end
    if body ~= sent[self.confirmed.target.path] then
      return { { path = self.confirmed.target.path, text = body } }
    end
    return nil
  end

  self:ensure_typst_path(self.confirmed.target.buf)
  local documents = {}
  for _, path in ipairs(self.confirmed.paths) do
    local bufnr = vim.fn.bufnr(path)
    if bufnr > 0 and vim.api.nvim_buf_is_loaded(bufnr) then
      local modified = vim.bo[bufnr].modified
      if modified or self.confirmed.unregistered[path] or sent[path] ~= nil then
        local body, size = text.buffer(bufnr)
        if size <= self.config.max_bytes then
          if sent[path] ~= body then
            table.insert(documents, { path = path, text = body })
          end
        elseif modified then
          self:warn_oversized(path, true)
        end
      end
    end
  end
  return #documents > 0 and documents or nil
end

--- Send one revision at a time and resnapshot if the buffer changes in flight.
--- A new attachment replaces its sync state, invalidating older replies.
function Session:update_now()
  if
    not self:is_ready()
    or not self.confirmed.target.buf
    or not vim.api.nvim_buf_is_loaded(self.confirmed.target.buf)
  then
    return
  end
  local sync = self.confirmed
  if sync.inflight then
    sync.requested = true
    return
  end
  sync.inflight = true
  local function finish()
    sync.inflight = false
    if sync.requested then
      sync.requested = false
      self:update_now()
      return
    end
    local reveal = sync.reveal
    sync.reveal = nil
    if reveal then
      self:send_reveal(reveal.buf, reveal.force)
    end
  end

  local documents = changed_documents(self, sync.sent)
  if not documents then
    finish()
    return
  end
  local path = self.confirmed.target.path
  self.confirmed.revision = self.confirmed.revision + 1
  self.client:request('preview.update', {
    owner = self.owner,
    revision = self.confirmed.revision,
    documents = documents,
  }, function(err, _, info)
    if self.confirmed ~= sync then
      return
    end
    local too_large = err and #documents > 0 and is_transport_error(err, info)
    if not err or too_large then
      if #documents == 0 then
        sync.sent[path] = nil
      end
      for _, document in ipairs(documents) do
        sync.sent[document.path] = document.text
        self.confirmed.unregistered[document.path] = nil
      end
    end
    if too_large then
      self:warn_transport()
    elseif err then
      if self:is_ready() then
        self.notify('Papyri update failed: ' .. err, vim.log.levels.WARN)
      end
    elseif #documents > 0 then
      self.warned_transport = false
    end
    finish()
  end)
end

function Session:schedule_update()
  if not self.confirmed then
    return
  end
  self.update_timer = timer.stop(self.update_timer)
  if self.config.debounce_ms == 0 then
    self:update_now()
    return
  end
  self.update_timer = timer.after(self.config.debounce_ms, function()
    self:update_now()
  end)
end

--- Reveal the cursor line. Normal follow is coalesced and suppressed briefly
--- after preview-driven jumps.
function Session:reveal(force)
  if not self:is_ready() then
    return
  end
  if not force and not self.config.follow then
    return
  end
  if vim.uv.hrtime() < (self.suppress_reveal_until or 0) then
    return
  end
  local bufnr = vim.api.nvim_get_current_buf()
  if self.confirmed.target.kind == 'typst' then
    local path = self:ensure_typst_path(bufnr)
    if not path then
      return
    end
    self.confirmed.target.buf = bufnr
    self.confirmed.target.path = path
  elseif bufnr ~= self.confirmed.target.buf then
    return
  end
  local function send()
    if not self:is_ready() or self.confirmed.target.buf ~= bufnr then
      return
    end
    local pending = self.confirmed.reveal
    self.confirmed.reveal = { buf = bufnr, force = force or (pending and pending.force) }
    self:update_now()
  end
  self.reveal_timer = timer.stop(self.reveal_timer)
  if self.config.debounce_ms == 0 then
    send()
    return
  end
  self.reveal_timer = timer.after(self.config.debounce_ms, send)
end

function Session:send_reveal(bufnr, force)
  if
    not self:is_ready()
    or self.confirmed.target.buf ~= bufnr
    or vim.api.nvim_get_current_buf() ~= bufnr
  then
    return
  end
  local sync = self.confirmed
  local cursor = vim.api.nvim_win_get_cursor(0)
  local line = vim.api.nvim_get_current_line()
  local suppress_until = vim.uv.hrtime() + constants.SUPPRESS_NS
  self.suppress_viewport_until = suppress_until
  self.suppress_scroll_sync_until = suppress_until
  self.client:request('preview.reveal', {
    owner = self.owner,
    path = self.confirmed.target.path,
    line = cursor[1] - 1,
    character = text.utf16_column(line, cursor[2]),
    align = 'center',
  }, function(err, result)
    if not force or self.confirmed ~= sync or not self:is_ready() then
      return
    end
    if err then
      self.notify('Papyri reveal failed: ' .. err, vim.log.levels.WARN)
    elseif result and result.skipped then
      local reasons = {
        inactive = 'The Papyri tab is not active; reveal skipped.',
        hidden = 'The Typst live pane is hidden; reveal skipped.',
        starting = 'The Typst live pane is still starting; reveal skipped.',
      }
      self.notify(reasons[result.reason] or 'Papyri skipped the reveal.', vim.log.levels.INFO)
    end
  end)
end

function Session:toggle_follow(enabled)
  if enabled == nil then
    self.config.follow = not self.config.follow
  else
    self.config.follow = enabled
  end
  self.notify(
    'Papyri follow is ' .. (self.config.follow and 'on' or 'off') .. '.',
    vim.log.levels.INFO,
    true
  )
end

function Session:sync_viewport()
  viewport.sync(self)
end

function Session:schedule_viewport_sync()
  viewport.schedule(self)
end

--- Apply a `preview.viewport` event without moving the cursor.
function Session:on_viewport(data)
  viewport.on_event(self, data)
end

function Session:toggle_scroll_sync(enabled)
  if enabled == nil then
    self.config.scroll_sync = not self.config.scroll_sync
  else
    self.config.scroll_sync = enabled
  end
  self.notify(
    'Papyri scroll sync is ' .. (self.config.scroll_sync and 'on' or 'off') .. '.',
    vim.log.levels.INFO,
    true
  )
end

local function is_suppressed(self, bufnr, path)
  if not self.suppressed then
    return false
  end
  if self.suppressed == path then
    return true
  end
  if vim.bo[bufnr].filetype == 'typst' then
    local root = paths.typst_root(bufnr, self.config) or path
    return root == self.suppressed
  end
  return false
end

local function adopt_typst_buffer(self, bufnr, path)
  if
    not (
      self:is_ready()
      and self.confirmed.target.kind == 'typst'
      and vim.bo[bufnr].filetype == 'typst'
    )
  then
    return false
  end
  local root = paths.typst_root(bufnr, self.config) or path
  if root ~= self.confirmed.target.root then
    return false
  end
  local current = self:ensure_typst_path(bufnr)
  if current then
    self.confirmed.target.buf = bufnr
    self.confirmed.target.path = current
    self:schedule_update()
    self:reveal(false)
  end
  return true
end

function Session:on_buf_enter(bufnr)
  if
    self.client.closed
    or not self.config.auto_attach
    or (self.desired and not self.client.connected)
  then
    return
  end
  local path = paths.attachable_path(bufnr, self.config)
  if not path then
    return
  end
  if is_suppressed(self, bufnr, path) then
    return
  end
  if adopt_typst_buffer(self, bufnr, path) then
    return
  end
  if
    self.confirmed
    and self.confirmed.target.buf == bufnr
    and self.confirmed.target.path == path
  then
    return
  end
  -- BufEnter and FileType often fire together; coalesce them and attach the
  -- buffer that is current once the burst settles.
  self.attach_timer = timer.stop(self.attach_timer)
  self.attach_timer = timer.after(constants.ATTACH_COALESCE_MS, function()
    if not self.config.auto_attach then
      return
    end
    local current = vim.api.nvim_get_current_buf()
    local current_path = paths.attachable_path(current, self.config)
    if not current_path or is_suppressed(self, current, current_path) then
      return
    end
    if adopt_typst_buffer(self, current, current_path) then
      return
    end
    if
      self.confirmed
      and self.confirmed.target.buf == current
      and self.confirmed.target.path == current_path
    then
      return
    end
    if not self.desired or self.desired.buf ~= current then
      self:attach(current, { quiet = true, automatic = true })
    end
  end)
end

function Session:on_text_changed(bufnr)
  if not self:is_ready() then
    return
  end
  if self.confirmed.target.kind == 'typst' then
    if self:ensure_typst_path(bufnr) then
      self:schedule_update()
    end
    return
  end
  if self.confirmed.target.buf == bufnr then
    self:schedule_update()
  end
end

function Session:on_write(bufnr)
  if self:is_ready() then
    if self.confirmed.target.kind == 'typst' then
      if self:ensure_typst_path(bufnr) then
        self:update_now()
      end
    elseif self.confirmed.target.buf == bufnr then
      self:update_now()
    end
    return
  end
  if self.config.auto_attach and not self.desired then
    self:on_buf_enter(bufnr)
  end
end

function Session:on_delete(bufnr)
  local path = text.path(bufnr)
  local desired = self.desired
  if desired and desired.root == path then
    self:stop(true, true)
    return
  end
  if
    desired
    and desired.buf == bufnr
    and (not self.confirmed or desired ~= self.confirmed.target)
  then
    self:stop(true, true)
    return
  end
  if not self.confirmed then
    return
  end
  if path == self.confirmed.target.root and desired and desired ~= self.confirmed.target then
    -- Detach is owner-wide. A path-scoped close retires only the old tab.
    clear(self)
    if self.client.connected then
      self.client:request('close', { path = path })
    end
    return
  end
  if self.confirmed.target.kind == 'typst' then
    if path == self.confirmed.target.root then
      self:stop(true, true)
      return
    end
    if path then
      self.confirmed.paths = vim.tbl_filter(function(value)
        return value ~= path
      end, self.confirmed.paths)
      self.confirmed.sent[path] = nil
      if self.confirmed.target.buf == bufnr then
        self.confirmed.target.buf = vim.fn.bufnr(self.confirmed.target.root)
        self.confirmed.target.path = self.confirmed.target.root
      end
    end
    return
  end
  if self.confirmed.target.buf ~= bufnr then
    return
  end
  self:stop(true, true)
end

function Session:shutdown()
  local done = false
  self:stop(false, true, function()
    done = true
  end)
  if not done then
    vim.wait(500, function()
      return done
    end, 10)
  end
end

function Session:on_disconnect()
  if self.desired then
    self.desired.options = { quiet = true, restore = true }
  end
  self.opening = nil
  clear(self)
end

function Session:on_connect()
  if not self:is_ready() then
    self:open_desired()
  end
end

function Session:restore()
  if not self:is_ready() then
    return
  end
  self.desired.options = { quiet = true, restore = true }
  clear(self)
  self:open_desired()
end

--- Open a preview click target, place the cursor, and run the focus command.
function Session:on_jump(data)
  return jump.open_source(data, {
    attached = self:is_ready(),
    owner = self.owner,
    root = self.confirmed and self.confirmed.target.root,
    focus_command = self.config.focus_command,
    on_before_open = function()
      local until_ns = vim.uv.hrtime() + constants.SUPPRESS_NS
      self.suppress_reveal_until = until_ns
      self.suppress_scroll_sync_until = until_ns
      self.suppress_viewport_until = until_ns
    end,
    on_open = function(bufnr, path)
      self.confirmed.target.buf = bufnr
      self.confirmed.target.path = path
      self:ensure_typst_path(bufnr)
    end,
  })
end

--- Merge host metadata, keeping local Typst additions until the host registers them.
function Session:merge_state(remote)
  local active = self.confirmed
  active.revision = math.max(active.revision, remote.revision or 0)
  active.paths = vim.deepcopy(remote.paths)
  for _, path in ipairs(remote.paths) do
    active.unregistered[path] = nil
  end
  for path in pairs(active.unregistered) do
    table.insert(active.paths, path)
  end
end

function Session:on_state(state)
  if type(state) ~= 'table' or not self:is_ready() then
    return
  end
  local current = state.attachment
  local target = self.confirmed.target
  if matches(current, self.owner, target) then
    self:merge_state(current)
    return
  end
  if current and current.reason == 'expired' then
    self:restore()
    return
  end
  self.desired = nil
  clear(self)
  self.suppressed = target.root
  if current and current.active and current.owner ~= self.owner then
    self.notify('Another editor took over the Papyri preview.', vim.log.levels.INFO)
  else
    self.notify('Papyri detached the preview.', vim.log.levels.INFO)
  end
end

return Session

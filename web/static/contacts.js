"use strict";

const contactFields = [
  ["surname", "姓"], ["given_name", "名"], ["company_name", "公司"],
  ["department", "部门"], ["job_title", "职务"], ["mobile_phone", "手机"],
];

function emailText(entry) {
  return entry.name ? entry.name + " <" + entry.address + ">" : entry.address;
}

function contactSearchText(item) {
  const info = item.contact;
  return [item.title, ...contactFields.map(([key]) => info[key]), ...info.emails.map(emailText),
    ...info.business_phones, ...info.home_phones, item.notes].join(" ");
}

function describeContact(item) {
  const info = item.contact;
  return [
    "联系人 · " + item.title, item.container_name,
    ...contactFields.map(([key, label]) => info[key] && label + " " + info[key]),
    info.emails.length && "邮箱 " + info.emails.map(emailText).join("、"),
    info.business_phones.length && "办公电话 " + info.business_phones.join("、"),
    info.home_phones.length && "家庭电话 " + info.home_phones.join("、"),
    item.notes && "备注 " + item.notes,
  ].filter(Boolean).join("\n");
}

function renderContacts(rows) {
  const list = $("contacts-view");
  const disabled = state.configured ? "先授权 Outlook 联系人，然后从同步面板拉取。" :
    "填写 config.json 中的 Outlook 客户端 ID 后，可授权并拉取联系人。";
  if (!rows.length) {
    list.replaceChildren(el("p", {class: "todo-empty"},
      state.contacts_enabled ? "没有符合条件的联系人。可新建或从 Outlook 拉取。" : disabled));
    return;
  }
  const lines = values => values.length ? values.map(value => el("div", {}, value)) : "—";
  const table = compact(["显示名称", "邮箱", "电话", "单位与职务", "文件夹", "同步状态"],
    rows.map(item => {
      const info = item.contact;
      const open = () => openItem(item);
      return [
        button(item.title, open, "todo-title"),
        lines(info.emails.map(entry => entry.address)),
        lines([info.mobile_phone, ...info.business_phones, ...info.home_phones].filter(Boolean)),
        lines([info.company_name, [info.department, info.job_title].filter(Boolean).join(" · ")].filter(Boolean)),
        item.container_name,
        button([badge(item.sync_state), item.sync_error ? " !" : ""], open, "link",
          {title: item.sync_error || "查看联系人"}),
      ];
    }));
  list.replaceChildren(
    ...(!state.contacts_enabled ? [el("p", {class: "todo-empty"}, disabled)] : []),
    el("div", {class: "contacts-scroll"}, table));
}

function openContact(item, onClose) {
  const drawer = $("drawer");
  drawerOnClose = onClose;
  const locked = item && !writable(item);
  const info = item?.contact || {};
  const choices = containers("contact", false);
  if (!choices.length) choices.push(["", "默认联系人"]);
  const chosen = (item ? item.container_id : $("filter-contact-folder").value) || choices[0][0];
  if (item?.container_id && !choices.some(([id]) => id === chosen)) choices.push([chosen, item.container_name]);

  const title = input("text", item?.title, {required: true, maxlength: 500});
  const folder = select(choices, chosen, {disabled: !!item?.remote_id});
  const details = contactFields.map(([key, label]) => [key, label, input("text", info[key])]);
  const listDetails = [
    ["emails", "邮箱（每行一个）", (info.emails || []).map(entry => entry.address)],
    ["business_phones", "办公电话（每行一个）", info.business_phones || []],
    ["home_phones", "家庭电话（每行一个）", info.home_phones || []],
  ].map(([key, label, values]) => [key, label, el("textarea", {rows: 2}, values.join("\n")), values]);
  const notes = el("textarea", {rows: 3}, item?.notes || "");
  const errorBox = el("div", {role: "status"});
  const submit = el("button", {class: "primary", type: "submit"}, "保存到本地");
  const controls = el("div", {class: locked ? "form-actions" : "form-actions editor-actions"},
    button("关闭", dismissDrawer), locked ? null : submit);
  if (item && !locked) {
    controls.prepend(button("删除", event => action(event.currentTarget, async () => {
      await api("/bulk", "POST", {ids: [item.local_id], action: "delete"});
      await reload();
      dismissDrawer();
      toast("已移至本地回收站", "success");
    }), "danger"));
  }

  const heading = el("div", {class: "dialog-head"},
    el("h2", {id: "drawer-title"}, item ? (locked ? "联系人详情" : "编辑联系人") : "新建联系人"),
    button("×", dismissDrawer, "icon-btn", {"aria-label": "关闭编辑"}));
  const form = el("form", {},
    errorBox, field("显示名称", title), field("联系人文件夹", folder),
    el("div", {class: "form-grid"}, details.map(([, label, control]) => field(label, control))),
    listDetails.map(([, label, control]) => field(label, control)),
    field("备注", notes), item?.sync_error ? notice(item.sync_error, "alert") : null, controls);
  moveEditorActions(form);
  if (locked) {
    for (const control of form.querySelectorAll("input, select, textarea")) control.disabled = true;
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    errorBox.replaceChildren();
    action(submit, async () => {
      const values = {};
      const contact = {};
      if (!item) values.kind = "contact";
      if (!item || title.value !== item.title) values.title = title.value;
      if (!item || notes.value !== item.notes) values.notes = notes.value;
      if (!item || folder.value !== item.container_id) values.container_id = folder.value;
      for (const [key, , control] of details) {
        if (!item || control.value !== info[key]) contact[key] = control.value;
      }
      for (const [key, , control, original] of listDetails) {
        if (item && control.value === original.join("\n")) continue;
        const entries = control.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
        contact[key] = key === "emails" ? entries.map(address =>
          (info.emails || []).find(entry => entry.address === address) || {address}) : entries;
      }
      if (Object.keys(contact).length) values.contact = contact;
      await api(item ? "/items/" + item.local_id : "/items", item ? "PATCH" : "POST", values);
      await reload();
      dismissDrawer();
      toast("已保存到本地", "success");
    }, error => errorBox.replaceChildren(notice(error.message, "alert")));
  });

  drawer.replaceChildren(heading, form);
  drawer.hidden = false;
  (locked ? heading.querySelector("button") : title).focus();
}

function authorizeContacts(control) {
  action(control, async () => {
    await api("/outlook/contacts/connect", "POST");
    await reload();
    openSync();
    $("dialog-content").prepend(notice("联系人已授权，点击「拉取」读取 Outlook 联系人。"));
  });
}

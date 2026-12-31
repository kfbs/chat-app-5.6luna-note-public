const baseUrl = process.env.LUNA_NOTE_URL || "http://127.0.0.1:3001";
const adminId = process.env.ADMIN_ID || "admin";
const adminPassword = process.env.ADMIN_PASSWORD || "admin1234";
const count = Number(process.env.DUMMY_USER_COUNT || 10);

if (!Number.isInteger(count) || count < 1 || count > 100) {
  throw new Error("DUMMY_USER_COUNT must be an integer between 1 and 100");
}

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: { ...(options.body ? { "content-type": "application/json" } : {}), ...(options.headers || {}) }
  });
  const json = await response.json().catch(() => null);
  return { response, json };
}

function cookieFrom(response) {
  return response.headers.get("set-cookie")?.split(";", 1)[0] || "";
}

const login = await request("/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ loginId: adminId, password: adminPassword })
});
if (!login.response.ok) throw new Error(`admin login failed: ${login.response.status} ${login.json?.error || ""}`);
const adminCookie = cookieFrom(login.response);

const usersResult = await request("/api/admin/users", { headers: { cookie: adminCookie } });
if (!usersResult.response.ok) throw new Error(`admin user list failed: ${usersResult.response.status}`);
const users = usersResult.json.users;

for (let index = 1; index <= count; index += 1) {
  const suffix = String(index).padStart(2, "0");
  const loginId = `dummy${suffix}`;
  const displayName = `ダミー職員${suffix}`;
  const password = `DummyUser${suffix}!`;
  let user = users.find((item) => item.loginId === loginId);

  if (!user) {
    const registration = await request("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ loginId, displayName, password })
    });
    if (registration.response.status !== 201) {
      throw new Error(`registration failed for ${loginId}: ${registration.response.status} ${registration.json?.error || ""}`);
    }
    user = registration.json.user;
    users.push(user);
  }

  if (user.status !== "approved") {
    const approval = await request(`/api/admin/users/${user.id}/approve`, {
      method: "POST",
      headers: { cookie: adminCookie }
    });
    if (!approval.response.ok) {
      throw new Error(`approval failed for ${loginId}: ${approval.response.status} ${approval.json?.error || ""}`);
    }
    user = approval.json.user;
  }

  console.log(`${loginId}\t${displayName}\t${password}\t${user.status}`);
}

console.log(`Seeded ${count} approved dummy users at ${baseUrl}.`);

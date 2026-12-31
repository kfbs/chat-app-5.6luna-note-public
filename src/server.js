import { createApp } from "./app.js";

const productionAdminPassword = process.env.ADMIN_PASSWORD || "";
if (process.env.NODE_ENV === "production" && (productionAdminPassword.length < 12 || productionAdminPassword === "admin1234")) {
  throw new Error("本番環境では12文字以上のADMIN_PASSWORDを設定してください");
}

const port = Number(process.env.PORT || 3000);
const app = await createApp();
app.listen(port, "0.0.0.0", () => {
  console.log(`LUNA NOTE listening on http://0.0.0.0:${port}`);
});

import { mysqlTable, varchar, datetime, text } from "drizzle-orm/mysql-core";
import type { InferSelectModel, InferInsertModel } from "drizzle-orm";

export const users = mysqlTable("users", {
  openId: varchar("open_id", { length: 255 }).primaryKey(),
  name: varchar("name", { length: 255 }),
  email: varchar("email", { length: 255 }),
  loginMethod: varchar("login_method", { length: 64 }),
  role: varchar("role", { length: 32 }),
  lastSignedIn: datetime("last_signed_in"),
});

export const widgetPrefs = mysqlTable("widget_prefs", {
  openId: varchar("open_id", { length: 255 }).primaryKey(),
  widgetIds: text("widget_ids").notNull(),
});

export type User = InferSelectModel<typeof users>;
export type InsertUser = InferInsertModel<typeof users>;
export type WidgetPref = InferSelectModel<typeof widgetPrefs>;
export type InsertWidgetPref = InferInsertModel<typeof widgetPrefs>;

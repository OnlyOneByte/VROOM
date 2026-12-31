import type { Column, Table } from 'drizzle-orm';
import { eq } from 'drizzle-orm';
import type { AppColumn, AppDb } from '../db/handle';
import { NotFoundError } from '../errors';

export abstract class RowRepository<T, TNew extends Record<string, unknown>> {
  constructor(
    protected db: AppDb,
    protected table: Table & { id: AppColumn }
  ) {}

  async findById(id: string): Promise<T | null> {
    const result = await this.db.select().from(this.table).where(eq(this.table.id, id)).limit(1);
    return (result[0] as T) || null;
  }

  async create(data: TNew): Promise<T> {
    const result = await this.db.insert(this.table).values(data).returning();
    return result[0] as T;
  }

  async update(id: string, data: Partial<TNew>): Promise<T> {
    const updateData = {
      ...data,
      ...('updatedAt' in this.table ? { updatedAt: new Date() } : {}),
    };

    const result = await this.db
      .update(this.table)
      .set(updateData)
      .where(eq(this.table.id, id))
      .returning();

    if (result.length === 0) {
      throw new NotFoundError('Resource');
    }

    return result[0] as T;
  }

  protected async findIdsByColumn(column: Column, value: unknown): Promise<string[]> {
    const rows = await this.db
      .select({ id: this.table.id })
      .from(this.table)
      .where(eq(column, value));
    return rows.map((r) => r.id as string);
  }
}

export abstract class BaseRepository<T, TNew extends Record<string, unknown>> extends RowRepository<
  T,
  TNew
> {
  async delete(id: string): Promise<void> {
    const result = await this.db.delete(this.table).where(eq(this.table.id, id)).returning();

    if (result.length === 0) {
      throw new NotFoundError('Resource');
    }
  }
}

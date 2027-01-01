export type Contact = {
  id: string;
  name: string;
  phone: string;
  sourceFile: string;
  confidence: number;
  needsReview: boolean;
  notes: string[];
  sourceText?: string;
};
export type OcrLine = { text: string; confidence: number; bbox?: { x0:number;y0:number;x1:number;y1:number } };
export type OcrResult = { engine: string; lines: OcrLine[]; text: string; error?: string };

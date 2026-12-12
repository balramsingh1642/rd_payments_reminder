import java.io.File;
import java.io.IOException;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.logging.Level;
import java.util.logging.Logger;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.text.PDFTextStripper;
import org.apache.pdfbox.text.TextPosition;

public class PdfTextDump extends PDFTextStripper {
    public PdfTextDump() throws IOException {
        super();
        setSortByPosition(true);
    }

    @Override
    protected void writeString(String text, List<TextPosition> textPositions) throws IOException {
        if (text == null || text.trim().isEmpty() || textPositions == null || textPositions.isEmpty()) {
            return;
        }
        TextPosition first = textPositions.get(0);
        float x = first.getXDirAdj();
        float y = first.getYDirAdj();
        String cleaned = text.replace('\t', ' ').replace('\r', ' ').replace('\n', ' ').trim();
        if (!cleaned.isEmpty()) {
            output.write(
                getCurrentPageNo()
                    + "\t"
                    + String.format(java.util.Locale.US, "%.2f", x)
                    + "\t"
                    + String.format(java.util.Locale.US, "%.2f", y)
                    + "\t"
                    + cleaned
                    + "\n"
            );
        }
    }

    @Override
    protected void writeWordSeparator() throws IOException {}

    @Override
    protected void writeLineSeparator() throws IOException {}

    public static void main(String[] args) throws Exception {
        if (args.length < 1) {
            System.err.println("Usage: PdfTextDump <pdf-path>");
            System.exit(1);
        }
        Logger.getLogger("org.apache.pdfbox").setLevel(Level.SEVERE);
        Logger.getLogger("org.apache.fontbox").setLevel(Level.SEVERE);

        try (PDDocument doc = PDDocument.load(new File(args[0]));
             Writer out = new OutputStreamWriter(System.out, StandardCharsets.UTF_8)) {
            PdfTextDump stripper = new PdfTextDump();
            stripper.writeText(doc, out);
            out.flush();
        }
    }
}
